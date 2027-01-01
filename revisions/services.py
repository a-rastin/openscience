from datetime import datetime, timedelta, timezone as datetime_timezone
import hashlib
import secrets
from pathlib import Path

from django.conf import settings
from django.db import IntegrityError, transaction
from django.db.models import Q

from access.conversation import clear_conversation_prompts
from access.models import MutationRetry
from audit.models import ManagerAction
from audit.redaction import normalize_reason
from orders.delivery import first_confirmed_original_delivery
from orders.documents import (
    DocumentError,
    _is_editable_docx,
    register_telegram_document,
)
from orders.models import (
    DELIVERY_ARCHIVE_PURPOSES,
    DocumentDeletion,
    FileReference,
    Order,
)
from orders.services import (
    TEHRAN_TZ,
    _gregorian,
    _solar_hijri,
    format_tehran_datetime,
)
from outbox import clock
from outbox.services import commit_obligation
from revisions.models import (
    OPEN_REVISION_STATUSES,
    Revision,
    RevisionPrompt,
    RevisionVersion,
)

REVISION_FEES = {
    "thesis_proposal": 100,
    "research_proposal": 100,
    "proposal_editing": 100,
    "thesis": 350,
    "thesis_editing": 350,
    "paper": 350,
}
REVISION_PROMPT_MESSAGE = "متن اصلاحیه یا فایل Word خود را ارسال کنید"
REVISION_PREVIEW_LIMIT = 120


def revision_text_preview(text, limit=REVISION_PREVIEW_LIMIT):
    if len(text) <= limit:
        return text
    return f"{text[:limit]}…"


class RevisionError(Exception):
    pass


class RevisionNotFound(RevisionError):
    pass


class RevisionIneligible(RevisionError):
    def __init__(self, reason="revision_ineligible"):
        super().__init__(reason)
        self.reason = reason


class RevisionAlreadyOpen(RevisionError):
    pass


class RevisionInvalid(RevisionError):
    def __init__(self, reason="invalid_revision_content"):
        super().__init__(reason)
        self.reason = reason


class RevisionRetryConflict(RevisionError):
    pass


class RevisionVersionConflict(RevisionError):
    def __init__(self, revision, order):
        super().__init__("revision_version_conflict")
        self.revision = revision
        self.order = order


class RevisionLocked(RevisionError):
    def __init__(self, revision, order):
        super().__init__("revision_locked")
        self.revision = revision
        self.order = order


class RevisionConfirmUnauthorized(RevisionError):
    pass


class RevisionConfirmNotFound(RevisionError):
    pass


class RevisionConfirmRetryConflict(RevisionError):
    pass


class RevisionConfirmStale(RevisionError):
    def __init__(self, revision, order):
        super().__init__("revision_version_conflict")
        self.revision = revision
        self.order = order


class RevisionConfirmUnavailable(RevisionError):
    def __init__(self, revision, reason):
        super().__init__(reason)
        self.revision = revision
        self.reason = reason


class RevisionReadyUnauthorized(RevisionError):
    pass


class RevisionReadyNotFound(RevisionError):
    pass


class RevisionReadyRetryConflict(RevisionError):
    pass


class RevisionReadyStale(RevisionError):
    def __init__(self, revision, order):
        super().__init__("order_version_conflict")
        self.revision = revision
        self.order = order


class RevisionReadyUnavailable(RevisionError):
    def __init__(self, revision, reason):
        super().__init__(reason)
        self.revision = revision
        self.reason = reason


def _solar_month_length(jy, jm):
    if jm <= 6:
        return 31
    if jm <= 11:
        return 30
    return (
        30
        if _solar_hijri(*_gregorian(jy, 12, 30)) == (jy, 12, 30)
        else 29
    )


def add_solar_hijri_month(instant):
    local = instant.astimezone(TEHRAN_TZ)
    jy, jm, jd = _solar_hijri(local.year, local.month, local.day)
    if jm == 12:
        target_year, target_month = jy + 1, 1
    else:
        target_year, target_month = jy, jm + 1
    target_day = min(jd, _solar_month_length(target_year, target_month))
    gy, gm, gd = _gregorian(target_year, target_month, target_day)
    target = datetime(
        gy,
        gm,
        gd,
        local.hour,
        local.minute,
        local.second,
        local.microsecond,
        tzinfo=TEHRAN_TZ,
    )
    return target.astimezone(datetime_timezone.utc)


def _prompt_view(order):
    return {
        "view": "revision_prompt",
        "message": REVISION_PROMPT_MESSAGE,
        "order": {"reference": order.reference},
        "buttons": [
            {
                "text": "بازگشت به سفارش",
                "action": f"order:{order.reference}",
            }
        ],
    }


def _resolve_revision_for_amend(order, expected_version, revision_reference):
    if revision_reference is not None:
        revision = (
            Revision.objects.select_for_update()
            .filter(order=order, reference=revision_reference)
            .first()
        )
        if revision is None:
            raise RevisionNotFound()
        return revision
    candidates = list(
        Revision.objects.select_for_update()
        .filter(order=order)
        .filter(
            Q(version=expected_version) | Q(versions__version=expected_version)
        )
        .distinct()
    )
    if len(candidates) > 1:
        latest = (
            Revision.objects.select_for_update()
            .filter(order=order)
            .order_by("-id")
            .first()
        )
        raise RevisionLocked(latest or candidates[0], order)
    if candidates:
        return candidates[0]
    revision = (
        Revision.objects.select_for_update()
        .filter(order=order)
        .order_by("-id")
        .first()
    )
    if revision is None:
        raise RevisionIneligible()
    return revision


def begin_revision_prompt(
    customer, order_reference, version=None, revision_reference=None
):
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .filter(customer=customer, reference=order_reference)
            .first()
        )
        if order is None:
            raise RevisionNotFound()
        if order.state != "delivered" or first_confirmed_original_delivery(
            order
        ) is None:
            raise RevisionIneligible()
        if version is None:
            if Revision.objects.filter(
                order=order, status__in=OPEN_REVISION_STATUSES
            ).exists():
                raise RevisionAlreadyOpen()
            revision = None
        else:
            revision = _resolve_revision_for_amend(
                order, version, revision_reference
            )
            if revision.status not in {
                "awaiting_fee",
                "awaiting_confirmation",
            }:
                raise RevisionLocked(revision, order)
        clear_conversation_prompts(customer)
        RevisionPrompt.objects.update_or_create(
            customer=customer,
            defaults={
                "order": order,
                "revision": revision,
                "version": version,
            },
        )
    return _prompt_view(order)


def _revision_result(revision, order):
    submitted_at = revision.submitted_at.astimezone(
        datetime_timezone.utc
    ).isoformat()
    needs_fee = (
        revision.eligibility == "paid"
        and revision.status == "awaiting_fee"
        and revision.fee_settled_at is None
    )
    if needs_fee:
        next_action = f"pay:revision_fee:{revision.reference}"
        status_text = "در انتظار پرداخت هزینه"
    else:
        next_action = "await_confirmation"
        status_text = "در انتظار تأیید مدیر"
    message = "\n".join(
        [
            "درخواست اصلاحیه ثبت شد.",
            f"کد اصلاحیه: {revision.reference}",
            f"نسخه: {revision.version}",
            f"زمان ثبت: {format_tehran_datetime(revision.submitted_at)}",
            f"هزینه: {revision.fee} استار",
            f"وضعیت: {status_text}",
        ]
    )
    view = {
        "reference": revision.reference,
        "order_reference": order.reference,
        "version": revision.version,
        "submitted_at": submitted_at,
        "eligibility": revision.eligibility,
        "fee": revision.fee,
        "status": revision.status,
        "next_action": next_action,
    }
    result = {
        "view": "revision_submitted",
        "message": message,
        "revision": view,
        "buttons": [
            {
                "text": "بازگشت به سفارش",
                "action": f"order:{order.reference}",
            }
        ],
        **{key: value for key, value in view.items() if key != "order_reference"},
    }
    if needs_fee:
        result["buttons"].insert(
            0,
            {
                "text": "پرداخت هزینه اصلاحیه",
                "action": f"pay:revision_fee:{revision.reference}",
            },
        )
    return result


def _validate_revision_file_reference(
    order, revision, file_reference, *, version=None
):
    if not isinstance(file_reference, str) or not file_reference.strip():
        raise DocumentError("invalid_document")
    document = (
        FileReference.objects.select_for_update()
        .filter(order=order, reference=file_reference.strip())
        .first()
    )
    if (
        document is None
        or not document.available
        or DocumentDeletion.objects.filter(file_reference=document).exists()
        or (
            document.revision_id is not None
            and document.revision_id != revision.pk
        )
    ):
        raise DocumentError("invalid_document")
    if not document.storage_path:
        raise DocumentError("invalid_document")
    root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
    try:
        path = Path(document.storage_path).resolve(strict=True)
        if not path.is_relative_to(root) or not path.is_file():
            raise DocumentError("invalid_document")
        content = path.read_bytes()
    except OSError:
        raise DocumentError("document_unavailable") from None
    if (
        (document.size is not None and len(content) != document.size)
        or (
            document.checksum
            and hashlib.sha256(content).hexdigest() != document.checksum
        )
        or not _is_editable_docx(content)
    ):
        raise DocumentError("invalid_document")
    document.revision = revision
    document.version = version if version is not None else revision.version
    document.save(update_fields=["revision", "version"])
    return document.reference


def submit_revision(
    customer,
    order_reference,
    *,
    text="",
    file_reference=None,
    telegram_document=None,
    retry_key,
    now=None,
):
    raw_text = text if isinstance(text, str) else ""
    normalized_text = raw_text.strip()
    mutation_input = {
        "order_reference": order_reference,
        "text": normalized_text,
        "file_reference": file_reference,
        "telegram_document": telegram_document,
    }
    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .filter(customer=customer, reference=order_reference)
                .first()
            )
            if order is None:
                raise RevisionNotFound()
            existing = MutationRetry.objects.filter(
                customer=customer,
                action="revision_submit",
                retry_key=retry_key,
            ).first()
            if existing is not None:
                if existing.input != mutation_input:
                    raise RevisionRetryConflict()
                RevisionPrompt.objects.filter(customer=customer).delete()
                return existing.result
            if telegram_document is not None and file_reference:
                raise DocumentError("invalid_document")
            if (
                telegram_document is None
                and not file_reference
                and not normalized_text
            ):
                raise RevisionInvalid("invalid_revision_content")
            if order.state != "delivered":
                raise RevisionIneligible()
            first_send = first_confirmed_original_delivery(order)
            if first_send is None:
                raise RevisionIneligible()
            if Revision.objects.filter(
                order=order, status__in=OPEN_REVISION_STATUSES
            ).exists():
                raise RevisionAlreadyOpen()
            if order.offering not in REVISION_FEES:
                raise RevisionInvalid("invalid_offering")
            raw_submitted = now or clock.now()
            if raw_submitted.tzinfo is None:
                submitted_at = raw_submitted.replace(tzinfo=datetime_timezone.utc)
            else:
                submitted_at = raw_submitted.astimezone(datetime_timezone.utc)
            cutoff = add_solar_hijri_month(first_send.sent_at)
            free_claimed = (
                Revision.objects.filter(order=order)
                .filter(Q(eligibility="free") | Q(fee=0))
                .exists()
            )
            if submitted_at <= cutoff and not free_claimed:
                eligibility = "free"
                fee = 0
                status = "awaiting_confirmation"
            else:
                eligibility = "paid"
                fee = REVISION_FEES[order.offering]
                status = "awaiting_fee"
            revision = Revision.objects.create(
                order=order,
                reference=secrets.token_urlsafe(12),
                fee=fee,
                status=status,
                eligibility=eligibility,
                version=1,
                submitted_at=submitted_at,
                request_text=(
                    normalized_text if telegram_document is None and not file_reference else ""
                ),
                created_at=submitted_at,
            )
            if telegram_document is not None:
                document_reference = register_telegram_document(
                    order,
                    "revision",
                    telegram_document,
                    retry_key=retry_key,
                    version=1,
                    revision=revision,
                    word_only=True,
                )
                revision.document_reference = document_reference
                revision.save(update_fields=["document_reference"])
            elif file_reference is not None:
                document_reference = _validate_revision_file_reference(
                    order, revision, file_reference, version=1
                )
                revision.document_reference = document_reference
                revision.save(update_fields=["document_reference"])
            RevisionVersion.objects.create(
                revision=revision,
                version=1,
                request_text=revision.request_text,
                document_reference=revision.document_reference,
                submitted_at=submitted_at,
            )
            result = _revision_result(revision, order)
            MutationRetry.objects.create(
                customer=customer,
                action="revision_submit",
                retry_key=retry_key,
                input=mutation_input,
                result=result,
                result_status=200,
                pending_work_ids=[],
            )
            clear_conversation_prompts(customer)
            return result
    except IntegrityError:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="revision_submit",
            retry_key=retry_key,
        ).first()
        if existing is not None:
            if existing.input != mutation_input:
                raise RevisionRetryConflict()
            return existing.result
        order = Order.objects.filter(
            customer=customer, reference=order_reference
        ).first()
        if order is not None and Revision.objects.filter(
            order=order, status__in=OPEN_REVISION_STATUSES
        ).exists():
            raise RevisionAlreadyOpen()
        raise


def revision_latest_view(revision, order):
    view = _revision_result(revision, order)["revision"]
    view["request_text"] = revision.request_text
    view["document_reference"] = revision.document_reference
    return view


def revision_content_view(customer, revision_reference):
    revision = (
        Revision.objects.select_related("order")
        .filter(order__customer=customer, reference=revision_reference)
        .first()
    )
    if revision is None:
        raise RevisionNotFound()
    lines = [
        "درخواست کامل اصلاحیه",
        f"کد سفارش: {revision.order.reference}",
        f"کد اصلاحیه: {revision.reference}",
        f"نسخه: {revision.version}",
    ]
    if revision.request_text:
        lines.append(f"متن درخواست:\n{revision.request_text}")
    elif revision.document_reference:
        lines.append("درخواست: فایل Word")
    return {
        "view": "revision_content",
        "message": "\n".join(lines),
        "order": {"reference": revision.order.reference},
        "revision": {
            "reference": revision.reference,
            "version": revision.version,
            "status": revision.status,
            "request_text": revision.request_text,
            "document_reference": revision.document_reference,
        },
        "buttons": [
            {
                "text": "بازگشت به سفارش",
                "action": f"order:{revision.order.reference}",
            }
        ],
    }


def _revision_amended_result(revision, order, submitted_at):
    result = _revision_result(revision, order)
    result["view"] = "revision_amended"
    result["message"] = result["message"].replace(
        "درخواست اصلاحیه ثبت شد.",
        "درخواست اصلاحیه به‌روزرسانی شد.",
        1,
    )
    result["amended_at"] = submitted_at.astimezone(
        datetime_timezone.utc
    ).isoformat()
    result["versions"] = [
        {
            "version": entry.version,
            "submitted_at": entry.submitted_at.astimezone(
                datetime_timezone.utc
            ).isoformat(),
            "request_text": entry.request_text,
            "document_reference": entry.document_reference,
        }
        for entry in RevisionVersion.objects.filter(
            revision=revision
        ).order_by("version")
    ]
    return result


def amend_revision(
    customer,
    order_reference,
    expected_version,
    revision_reference=None,
    *,
    text="",
    file_reference=None,
    telegram_document=None,
    retry_key,
    now=None,
):
    raw_text = text if isinstance(text, str) else ""
    normalized_text = raw_text.strip()
    mutation_input = None
    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .filter(customer=customer, reference=order_reference)
                .first()
            )
            if order is None:
                raise RevisionNotFound()
            revision = _resolve_revision_for_amend(
                order, expected_version, revision_reference
            )
            mutation_input = {
                "order_reference": order_reference,
                "revision_reference": revision.reference,
                "expected_version": expected_version,
                "text": normalized_text,
                "file_reference": file_reference,
                "telegram_document": telegram_document,
            }
            existing = MutationRetry.objects.filter(
                customer=customer,
                action="revision_amend",
                retry_key=retry_key,
            ).first()
            if existing is not None:
                if existing.input != mutation_input:
                    raise RevisionRetryConflict()
                RevisionPrompt.objects.filter(customer=customer).delete()
                return existing.result
            if telegram_document is not None and file_reference:
                raise DocumentError("invalid_document")
            if (
                telegram_document is None
                and not file_reference
                and not normalized_text
            ):
                raise RevisionInvalid("invalid_revision_content")
            if revision.status not in {
                "awaiting_fee",
                "awaiting_confirmation",
            }:
                raise RevisionLocked(revision, order)
            if expected_version != revision.version:
                raise RevisionVersionConflict(revision, order)
            raw_submitted = now or clock.now()
            if raw_submitted.tzinfo is None:
                submitted_at = raw_submitted.replace(tzinfo=datetime_timezone.utc)
            else:
                submitted_at = raw_submitted.astimezone(datetime_timezone.utc)
            target_version = revision.version + 1
            if telegram_document is not None:
                document_reference = register_telegram_document(
                    order,
                    "revision",
                    telegram_document,
                    retry_key=retry_key,
                    version=target_version,
                    revision=revision,
                    word_only=True,
                )
            elif file_reference is not None:
                document_reference = _validate_revision_file_reference(
                    order, revision, file_reference, version=target_version
                )
            else:
                document_reference = ""
            revision.version = target_version
            revision.request_text = (
                normalized_text
                if telegram_document is None and not file_reference
                else ""
            )
            revision.document_reference = document_reference
            revision.save(
                update_fields=["version", "request_text", "document_reference"]
            )
            RevisionVersion.objects.create(
                revision=revision,
                version=target_version,
                request_text=revision.request_text,
                document_reference=revision.document_reference,
                submitted_at=submitted_at,
            )
            result = _revision_amended_result(revision, order, submitted_at)
            MutationRetry.objects.create(
                customer=customer,
                action="revision_amend",
                retry_key=retry_key,
                input=mutation_input,
                result=result,
                result_status=200,
                pending_work_ids=[],
            )
            clear_conversation_prompts(customer)
            return result
    except IntegrityError:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="revision_amend",
            retry_key=retry_key,
        ).first()
        if existing is not None:
            if existing.input != mutation_input:
                raise RevisionRetryConflict()
            return existing.result
        order = (
            Order.objects.filter(
                customer=customer, reference=order_reference
            )
            .first()
        )
        if order is not None:
            if revision_reference is not None:
                revision = Revision.objects.filter(
                    order=order, reference=revision_reference
                ).first()
            else:
                revision = (
                    Revision.objects.filter(order=order)
                    .order_by("-id")
                    .first()
                )
            if revision is not None and expected_version != revision.version:
                raise RevisionVersionConflict(revision, order)
        raise


def has_prompt(customer):
    return RevisionPrompt.objects.filter(customer=customer).exists()


def _confirmation_authorized(actor):
    return bool(
        getattr(actor, "is_authenticated", False)
        and getattr(actor, "is_active", False)
        and getattr(actor, "is_staff", False)
        and actor.has_perm("revisions.change_revision")
    )


def _confirmation_matches(
    existing, revision, order, actor, reviewed_version, reason
):
    return (
        existing.manager_id == actor.pk
        and existing.target_type == "revision"
        and existing.target_id == str(revision.pk)
        and existing.operation == "confirm_revision"
        and existing.before.get("version") == reviewed_version
        and existing.before.get("order_reference") == order.reference
        and existing.reason == reason
    )


def confirm_revision(
    revision_id, *, reviewed_version, actor, correlation_key, reason=""
):
    reason = normalize_reason(reason)
    if not _confirmation_authorized(actor):
        raise RevisionConfirmUnauthorized()
    if (
        isinstance(reviewed_version, bool)
        or not isinstance(reviewed_version, int)
        or reviewed_version < 1
    ):
        raise ValueError("reviewed_version must be a positive integer")
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise ValueError(
            "correlation_key must be a non-empty string up to 64 characters"
        )
    stub = Revision.objects.filter(pk=revision_id).first()
    if stub is None:
        raise RevisionConfirmNotFound()
    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .filter(pk=stub.order_id)
                .first()
            )
            if order is None:
                raise RevisionConfirmNotFound()
            revision = (
                Revision.objects.select_for_update()
                .select_related("order")
                .filter(pk=revision_id)
                .first()
            )
            if revision is None:
                raise RevisionConfirmNotFound()
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing is not None:
                if not _confirmation_matches(
                    existing, revision, order, actor, reviewed_version, reason
                ):
                    raise RevisionConfirmRetryConflict()
                return revision
            if revision.status in {"confirmed", "delivered"}:
                if reviewed_version != revision.version:
                    raise RevisionConfirmStale(revision, order)
                raise RevisionConfirmUnavailable(revision, "already_confirmed")
            if revision.status == "awaiting_fee" or (
                revision.fee > 0 and revision.fee_settled_at is None
            ):
                raise RevisionConfirmUnavailable(
                    revision, "revision_fee_unpaid"
                )
            if revision.status != "awaiting_confirmation":
                raise RevisionConfirmUnavailable(
                    revision, "not_awaiting_confirmation"
                )
            if reviewed_version != revision.version:
                raise RevisionConfirmStale(revision, order)
            current = clock.now()
            if current.tzinfo is None:
                current = current.replace(tzinfo=datetime_timezone.utc)
            else:
                current = current.astimezone(datetime_timezone.utc)
            due = current + timedelta(hours=96)
            previous_status = revision.status
            previous_version = revision.version
            revision.status = "confirmed"
            revision.confirmed_at = current
            revision.due_at = due
            revision.save(
                update_fields=["status", "confirmed_at", "due_at"]
            )
            order.revision_confirmed_at = current
            order.revision_due_at = due
            order.save(
                update_fields=["revision_confirmed_at", "revision_due_at"]
            )
            ManagerAction.objects.create(
                manager=actor,
                target_type="revision",
                target_id=str(revision.pk),
                operation="confirm_revision",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "status": previous_status,
                    "version": previous_version,
                    "order_reference": order.reference,
                    "confirmed_at": None,
                    "due_at": None,
                },
                after={
                    "status": revision.status,
                    "version": revision.version,
                    "order_reference": order.reference,
                    "confirmed_at": current.isoformat(),
                    "due_at": due.isoformat(),
                    "fee": revision.fee,
                    "eligibility": revision.eligibility,
                },
            )
            return revision
    except IntegrityError:
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is None:
            raise
        revision = Revision.objects.filter(pk=revision_id).first()
        order = Order.objects.filter(pk=stub.order_id).first()
        if (
            revision is None
            or order is None
            or not _confirmation_matches(
                existing, revision, order, actor, reviewed_version, reason
            )
        ):
            raise RevisionConfirmRetryConflict()
        return revision


def _ready_matches(existing, revision, order, actor, reviewed_version, reason):
    return (
        existing.manager_id == actor.pk
        and existing.target_type == "revision"
        and existing.target_id == str(revision.pk)
        and existing.operation == "mark_revision_ready"
        and existing.before.get("version") == reviewed_version
        and existing.before.get("order_reference") == order.reference
        and existing.reason == reason
    )


def mark_revision_ready(
    revision_id, *, reviewed_version, actor, correlation_key, reason=""
):
    reason = normalize_reason(reason)
    if not _confirmation_authorized(actor):
        raise RevisionReadyUnauthorized()
    if (
        isinstance(reviewed_version, bool)
        or not isinstance(reviewed_version, int)
        or reviewed_version < 1
    ):
        raise ValueError("reviewed_version must be a positive integer")
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise ValueError(
            "correlation_key must be a non-empty string up to 64 characters"
        )
    stub = Revision.objects.filter(pk=revision_id).first()
    if stub is None:
        raise RevisionReadyNotFound()
    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .select_related("customer")
                .filter(pk=stub.order_id)
                .first()
            )
            if order is None:
                raise RevisionReadyNotFound()
            revision = (
                Revision.objects.select_for_update()
                .filter(pk=revision_id)
                .first()
            )
            if revision is None:
                raise RevisionReadyNotFound()
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing is not None:
                if not _ready_matches(
                    existing, revision, order, actor, reviewed_version, reason
                ):
                    raise RevisionReadyRetryConflict()
                return revision
            if revision.status == "delivered":
                raise RevisionReadyUnavailable(revision, "already_delivered")
            if revision.status != "confirmed":
                raise RevisionReadyUnavailable(revision, "not_confirmed")
            if order.version != reviewed_version:
                raise RevisionReadyStale(revision, order)
            if ManagerAction.objects.filter(
                target_type="revision",
                target_id=str(revision.pk),
                operation="mark_revision_ready",
            ).exists():
                raise RevisionReadyUnavailable(revision, "already_ready")
            archive = (
                FileReference.objects.filter(
                    order=order,
                    revision=revision,
                    purpose__in=DELIVERY_ARCHIVE_PURPOSES,
                )
                .order_by("-id")
                .first()
            )
            if (
                archive is None
                or not archive.available
                or DocumentDeletion.objects.filter(
                    file_reference=archive
                ).exists()
            ):
                raise RevisionReadyUnavailable(
                    revision, "archive_unavailable"
                )
            if archive.version != order.version:
                raise RevisionReadyStale(revision, order)
            work = commit_obligation(
                work_type="file_release",
                effect_key=f"release:{order.reference}:v{archive.version}",
                target_version=archive.version,
                payload={
                    "order_reference": order.reference,
                    "telegram_id": order.customer.telegram_id,
                    "document_reference": archive.reference,
                },
            )
            ManagerAction.objects.create(
                manager=actor,
                target_type="revision",
                target_id=str(revision.pk),
                operation="mark_revision_ready",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "status": revision.status,
                    "order_reference": order.reference,
                    "version": reviewed_version,
                    "archive_reference": archive.reference,
                    "archive_version": archive.version,
                },
                after={
                    "status": revision.status,
                    "order_reference": order.reference,
                    "version": archive.version,
                    "archive_reference": archive.reference,
                    "archive_version": archive.version,
                    "release_effect_key": work.effect_key,
                },
            )
            return revision
    except IntegrityError:
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is None:
            raise
        revision = Revision.objects.filter(pk=revision_id).first()
        order = Order.objects.filter(pk=stub.order_id).first()
        if (
            revision is None
            or order is None
            or not _ready_matches(
                existing, revision, order, actor, reviewed_version, reason
            )
        ):
            raise RevisionReadyRetryConflict() from None
        return revision


def submit_revision_prompt(
    customer,
    text,
    *,
    retry_key,
    file_reference=None,
    telegram_document=None,
):
    prompt = (
        RevisionPrompt.objects.select_related("order", "revision")
        .filter(customer=customer)
        .first()
    )
    if prompt is None:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="revision_amend",
            retry_key=retry_key,
        ).first()
        if existing is not None:
            return amend_revision(
                customer,
                existing.input.get("order_reference"),
                existing.input.get("expected_version"),
                existing.input.get("revision_reference"),
                text=text,
                file_reference=file_reference,
                telegram_document=telegram_document,
                retry_key=retry_key,
            )
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="revision_submit",
            retry_key=retry_key,
        ).first()
        if existing is None:
            return None
        order_reference = existing.input.get("order_reference")
        if not isinstance(order_reference, str):
            raise RevisionRetryConflict()
        return submit_revision(
            customer,
            order_reference,
            text=text,
            file_reference=file_reference,
            telegram_document=telegram_document,
            retry_key=retry_key,
        )
    if prompt.version is not None:
        return amend_revision(
            customer,
            prompt.order.reference,
            prompt.version,
            prompt.revision.reference if prompt.revision_id else None,
            text=text,
            file_reference=file_reference,
            telegram_document=telegram_document,
            retry_key=retry_key,
        )
    return submit_revision(
        customer,
        prompt.order.reference,
        text=text,
        file_reference=file_reference,
        telegram_document=telegram_document,
        retry_key=retry_key,
    )
