import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone as datetime_timezone
from pathlib import Path

from django.conf import settings
from django.db import transaction

from access.membership import (
    ChannelMembershipRequired,
    MembershipCheckUnavailable,
    require_channel_membership,
)
from orders.models import (
    DELIVERY_ARCHIVE_PURPOSES,
    DeliveryAttempt,
    DeliverySend,
    DocumentDeletion,
    FileReference,
    Order,
)
from outbox.models import OutboxWork
from outbox.telegram import TelegramAdapter, TelegramError
from orders.transfers import (
    TransferRejected,
    default_transfer_gate,
)

DELIVERY_ELIGIBLE_STATES = {"paid_awaiting_delivery", "delivered"}
UNRESOLVED_ATTEMPT_STATUSES = ("in_flight", "uncertain")


class DeliveryRejected(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class DeliveryDeferred(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class DeliveryWaitingForMembership(Exception):
    def __init__(self, reason="channel_membership_required"):
        super().__init__(reason)
        self.reason = reason


class DeliveryMembershipUnavailable(Exception):
    def __init__(self, reason="membership_check_unavailable"):
        super().__init__(reason)
        self.reason = reason


class DeliveryUncertain(Exception):
    def __init__(self, reason="telegram_outcome_uncertain"):
        super().__init__(reason)
        self.reason = reason


class DeliveryResendNotFound(Exception):
    pass


class DeliveryResendConflict(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class DeliveryResendUnauthorized(Exception):
    pass


@dataclass
class DeliveryResult:
    send: DeliverySend
    response: dict
    already_confirmed: bool = False


class OrderFileNotFound(Exception):
    pass


class OrderFileUnavailable(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class OrderFileSendPending(Exception):
    def __init__(self, reason=""):
        super().__init__(reason)
        self.reason = reason


class _Unavailable(Exception):
    pass


def _extract_message_id(response):
    if not isinstance(response, dict):
        return None
    result = response.get("result")
    container = result if isinstance(result, dict) else response
    message_id = container.get("message_id")
    if (
        isinstance(message_id, bool)
        or not isinstance(message_id, int)
        or message_id < 1
    ):
        return None
    return message_id


def _extract_timestamp(response):
    if not isinstance(response, dict):
        return None
    result = response.get("result")
    container = result if isinstance(result, dict) else response
    value = container.get("date")
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value > 0:
        return datetime.fromtimestamp(
            int(value), tz=datetime_timezone.utc
        )
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return None
        return value.astimezone(datetime_timezone.utc)
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            return None
        return parsed.astimezone(datetime_timezone.utc)
    return None


def _synthetic_response(send):
    return {
        "ok": True,
        "result": {
            "message_id": send.message_id,
            "date": int(send.sent_at.timestamp()),
        },
    }


def _load_verified_bytes(document):
    path = _verify_document_file(document)
    try:
        return path.read_bytes()
    except OSError:
        raise _Unavailable() from None


def _verify_document_file(document):
    if not document.storage_path or not document.checksum or document.size is None:
        raise _Unavailable()
    root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
    try:
        path = Path(document.storage_path).resolve(strict=True)
    except OSError:
        raise _Unavailable() from None
    if not path.is_relative_to(root) or not path.is_file():
        raise _Unavailable()
    try:
        if path.stat().st_size != document.size:
            raise _Unavailable()
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            while True:
                chunk = handle.read(64 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
    except OSError:
        raise _Unavailable() from None
    if digest.hexdigest() != document.checksum:
        raise _Unavailable()
    return path


def _final_payment_paid(order):
    from payments.models import PaymentObligation
    from quotes.models import Quote

    quote = Quote.objects.filter(order=order).first()
    if quote is None:
        return True
    return PaymentObligation.objects.filter(
        quote=quote, kind="final_payment", status="paid"
    ).exists()


def _validate_release_locked(
    order,
    document_reference,
    target_version,
    recipient_telegram_id=None,
    *,
    historical=False,
):
    if not historical and order.version != target_version:
        raise DeliveryRejected("target_version_changed")
    if order.state not in DELIVERY_ELIGIBLE_STATES:
        raise DeliveryRejected("release_ineligible")
    if not _final_payment_paid(order):
        raise DeliveryRejected("release_ineligible")
    if recipient_telegram_id is not None and (
        isinstance(recipient_telegram_id, bool)
        or not isinstance(recipient_telegram_id, int)
        or recipient_telegram_id != order.customer.telegram_id
    ):
        raise DeliveryRejected("release_ineligible")
    document = FileReference.objects.filter(
        order=order, reference=document_reference
    ).first()
    if document is None:
        if FileReference.objects.filter(
            reference=document_reference
        ).exists():
            raise DeliveryRejected("release_ineligible")
        raise DeliveryDeferred("release_archive_unavailable")
    if DocumentDeletion.objects.filter(file_reference=document).exists():
        raise DeliveryRejected("document_deleted")
    if not document.available:
        raise DeliveryDeferred("release_archive_unavailable")
    if document.purpose not in DELIVERY_ARCHIVE_PURPOSES:
        raise DeliveryRejected("release_ineligible")
    if document.revision_id is not None:
        from revisions.models import Revision

        revision = Revision.objects.filter(
            pk=document.revision_id, order=order
        ).first()
        allowed_statuses = (
            {"confirmed", "delivered"} if historical else {"confirmed"}
        )
        if revision is None or revision.status not in allowed_statuses:
            raise DeliveryRejected("release_ineligible")
    if historical:
        if document.version > order.version or target_version not in {
            document.version,
            order.version,
        }:
            raise DeliveryRejected("target_version_changed")
    elif document.version != target_version:
        raise DeliveryRejected("target_version_changed")
    try:
        path = _verify_document_file(document)
    except _Unavailable:
        raise DeliveryRejected("release_archive_unavailable") from None
    return document, path


def unresolved_attempts(*, order, document=None, version=None):
    from django.db.models import Exists, OuterRef

    active_child = DeliveryAttempt.objects.filter(
        source_attempt=OuterRef("pk"),
        status__in=["in_flight", "uncertain", "confirmed"],
    )
    attempts = (
        DeliveryAttempt.objects.filter(
            order=order, status__in=UNRESOLVED_ATTEMPT_STATUSES
        )
        .exclude(Exists(active_child))
        .order_by("id")
    )
    if document is not None:
        attempts = attempts.filter(file_reference=document)
    if version is not None:
        attempts = attempts.filter(version=version)
    return attempts


def _mark_attempt(attempt, *, status, reason="", outcome):
    attempt.status = status
    attempt.failure_reason = reason
    attempt.outcome = outcome
    attempt.save(update_fields=["status", "failure_reason", "outcome", "updated_at"])


def _begin_attempt(
    *,
    order,
    document,
    work_id,
    version,
    recipient,
    kind,
    source_attempt_id,
):
    return DeliveryAttempt.objects.create(
        order=order,
        file_reference=document,
        work_id=work_id,
        source_attempt_id=source_attempt_id,
        kind=kind,
        version=version,
        recipient_telegram_id=recipient,
        status="in_flight",
        outcome={"state": "in_flight"},
    )


def _send_document(
    telegram, *, recipient, filename, document, path, gate=None
):
    gate = gate or default_transfer_gate()
    expected_size = document.size or path.stat().st_size
    try:
        with gate.admit(expected_size):
            try:
                if callable(getattr(telegram, "send_document_file", None)):
                    response = telegram.send_document_file(
                        recipient, filename, path
                    )
                else:
                    response = telegram.send_document_bytes(
                        recipient, filename, path.read_bytes()
                    )
            except TelegramError as error:
                if error.ambiguous:
                    reason = (
                        error.reason or "telegram_outcome_uncertain"
                    )
                    return {
                        "response": None,
                        "status": "uncertain",
                        "reason": reason,
                        "failure": DeliveryUncertain(reason),
                    }
                reason = error.reason or "telegram_failure"
                return {
                    "response": None,
                    "status": "failed",
                    "reason": reason,
                    "failure": error,
                }
            except Exception:
                reason = "telegram_outcome_uncertain"
                return {
                    "response": None,
                    "status": "uncertain",
                    "reason": reason,
                    "failure": DeliveryUncertain(reason),
                }
    except TransferRejected:
        return {
            "response": None,
            "status": "failed",
            "reason": "insufficient_temporary_space",
            "failure": DeliveryDeferred("insufficient_temporary_space"),
        }
    message_id = _extract_message_id(response)
    sent_at = _extract_timestamp(response)
    if message_id is None or sent_at is None:
        reason = "telegram_invalid_response"
        return {
            "response": response,
            "status": "uncertain",
            "reason": reason,
            "failure": DeliveryUncertain(reason),
        }
    return {
        "response": response,
        "status": "confirmed",
        "message_id": message_id,
        "sent_at": sent_at,
        "failure": None,
    }


def _apply_attempt_result_locked(attempt, order, result):
    if result["status"] == "uncertain":
        reason = result["reason"]
        _mark_attempt(
            attempt,
            status="uncertain",
            reason=reason,
            outcome={"state": "uncertain", "reason": reason},
        )
        return None, result["failure"]
    if result["status"] == "failed":
        reason = result["reason"]
        _mark_attempt(
            attempt,
            status="failed",
            reason=reason,
            outcome={"state": "failed", "reason": reason},
        )
        return None, result["failure"]
    message_id = result["message_id"]
    sent_at = result["sent_at"]
    attempt.status = "confirmed"
    attempt.message_id = message_id
    attempt.sent_at = sent_at
    attempt.failure_reason = ""
    attempt.outcome = {
        "state": "confirmed",
        "message_id": message_id,
        "sent_at": sent_at.isoformat(),
    }
    attempt.save(
        update_fields=[
            "status",
            "message_id",
            "sent_at",
            "failure_reason",
            "outcome",
            "updated_at",
        ]
    )
    send = DeliverySend.objects.create(
        order=order,
        file_reference_id=attempt.file_reference_id,
        work_id=attempt.work_id,
        version=attempt.version,
        recipient_telegram_id=attempt.recipient_telegram_id,
        message_id=message_id,
        sent_at=sent_at,
    )
    if order.state == "paid_awaiting_delivery":
        order.state = "delivered"
        order.save(update_fields=["state"])
    if attempt.file_reference_id is not None:
        from revisions.models import Revision

        archive = FileReference.objects.filter(
            pk=attempt.file_reference_id, order=order
        ).first()
        if archive is not None and archive.revision_id is not None:
            revision = (
                Revision.objects.select_for_update()
                .filter(
                    pk=archive.revision_id,
                    order=order,
                    status="confirmed",
                )
                .first()
            )
            if revision is not None:
                revision_archive = (
                    FileReference.objects.filter(
                        order=order,
                        revision=revision,
                        purpose__in=DELIVERY_ARCHIVE_PURPOSES,
                    )
                    .order_by("-id")
                    .first()
                )
                if (
                    revision_archive is not None
                    and revision_archive.pk == archive.pk
                    and archive.version == attempt.version == send.version
                ):
                    revision.status = "delivered"
                    revision.save(update_fields=["status"])
    return send, None


def deliver_order_archive(
    *,
    order_reference,
    document_reference,
    target_version,
    recipient_telegram_id=None,
    work=None,
    telegram,
    now=None,
    membership_check=None,
    kind="initial",
    source_attempt=None,
):
    error = None
    result = None
    attempt = None
    order_id = None
    content = None
    recipient = None
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .select_related("customer")
            .filter(reference=order_reference)
            .first()
        )
        if order is None:
            raise DeliveryRejected("target_version_changed")
        if work is not None and source_attempt is None:
            existing = (
                DeliverySend.objects.filter(work=work)
                .order_by("id")
                .first()
            )
            if existing is not None:
                return DeliveryResult(
                    existing, _synthetic_response(existing), True
                )
        document, content = _validate_release_locked(
            order,
            document_reference,
            target_version,
            recipient_telegram_id,
            historical=kind in {"redelivery", "resend"},
        )
        document_path = content
        unresolved = list(
            unresolved_attempts(
                order=order, document=document, version=target_version
            )
        )
        if unresolved:
            for attempt in unresolved:
                if attempt.status == "in_flight":
                    _mark_attempt(
                        attempt,
                        status="uncertain",
                        reason="telegram_outcome_uncertain",
                        outcome={
                            "state": "uncertain",
                            "reason": "telegram_outcome_uncertain",
                        },
                    )
            reason = (
                unresolved[-1].failure_reason
                or "telegram_outcome_uncertain"
            )
            error = DeliveryUncertain(reason)
        else:
            checker = membership_check or require_channel_membership
            try:
                checker(order.customer.telegram_id)
            except ChannelMembershipRequired:
                error = DeliveryWaitingForMembership()
            except MembershipCheckUnavailable:
                error = DeliveryMembershipUnavailable()
            else:
                recipient = (
                    recipient_telegram_id
                    if recipient_telegram_id is not None
                    else order.customer.telegram_id
                )
                attempt = _begin_attempt(
                    order=order,
                    document=document,
                    work_id=work.pk if work is not None else None,
                    version=document.version,
                    recipient=recipient,
                    kind=kind,
                    source_attempt_id=(
                        source_attempt.pk
                        if source_attempt is not None
                        else None
                    ),
                )
                order_id = order.pk
                order_reference = order.reference
    if error is not None:
        raise error
    if attempt is None:
        return result
    send_result = _send_document(
        telegram,
        recipient=recipient,
        filename=f"{order_reference}.zip",
        document=document,
        path=document_path,
    )
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .select_related("customer")
            .filter(pk=order_id)
            .first()
        )
        locked_attempt = (
            DeliveryAttempt.objects.select_for_update()
            .filter(pk=attempt.pk)
            .first()
        )
        if (
            order is None
            or locked_attempt is None
            or locked_attempt.status != "in_flight"
        ):
            error = DeliveryUncertain("telegram_outcome_uncertain")
        else:
            send, failure = _apply_attempt_result_locked(
                locked_attempt, order, send_result
            )
            if failure is not None:
                error = failure
            else:
                result = DeliveryResult(send, send_result["response"])
    if error is not None:
        raise error
    return result


def first_confirmed_original_delivery(order):
    return (
        DeliverySend.objects.select_related("file_reference")
        .filter(order=order, file_reference__revision__isnull=True)
        .order_by("sent_at", "id")
        .first()
    )


def _manager_can_resend(actor):
    return bool(
        getattr(actor, "is_authenticated", False)
        and getattr(actor, "is_active", False)
        and getattr(actor, "is_staff", False)
        and actor.has_perm("orders.change_order")
    )


def attempt_can_resend(attempt):
    return attempt.status == "uncertain" and not (
        DeliveryAttempt.objects.filter(
            source_attempt=attempt,
            status__in=["in_flight", "uncertain", "confirmed"],
        ).exists()
    )


def _confirmed_child_result(attempt):
    child = (
        DeliveryAttempt.objects.filter(
            source_attempt=attempt, status="confirmed"
        )
        .order_by("-id")
        .first()
    )
    if child is None:
        raise DeliveryResendConflict("resend_not_confirmed")
    send = (
        DeliverySend.objects.filter(
            order=attempt.order,
            file_reference=attempt.file_reference,
            message_id=child.message_id,
        )
        .order_by("-id")
        .first()
    )
    if send is None:
        raise DeliveryResendConflict("resend_not_confirmed")
    return DeliveryResult(send, _synthetic_response(send), True)


def resend_delivery_attempt(
    attempt_id,
    *,
    actor,
    correlation_key,
    reason="",
    telegram=None,
    now=None,
    membership_check=None,
):
    from audit.models import ManagerAction
    from audit.redaction import normalize_reason
    from outbox import clock

    reason = normalize_reason(reason)
    if not _manager_can_resend(actor):
        raise DeliveryResendUnauthorized()
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise DeliveryResendConflict("invalid_correlation_key")
    now = now or clock.now()
    telegram = telegram or TelegramAdapter()
    order_id = (
        DeliveryAttempt.objects.filter(pk=attempt_id)
        .values_list("order_id", flat=True)
        .first()
    )
    if order_id is None:
        raise DeliveryResendNotFound()
    error = None
    result = None
    new_attempt = None
    content = None
    recipient = None
    order_reference = None
    source_attempt_id = None
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .select_related("customer")
            .filter(pk=order_id)
            .first()
        )
        if order is None:
            raise DeliveryResendNotFound()
        attempt = (
            DeliveryAttempt.objects.select_for_update()
            .select_related("file_reference")
            .filter(pk=attempt_id)
            .first()
        )
        if attempt is None:
            raise DeliveryResendNotFound()
        existing_action = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing_action is not None:
            matches = (
                existing_action.manager_id == actor.pk
                and existing_action.target_type == "delivery_attempt"
                and existing_action.target_id == str(attempt.pk)
                and existing_action.operation == "resend_delivery_attempt"
                and existing_action.reason == reason
            )
            if not matches:
                raise DeliveryResendConflict("retry_key_conflict")
            return _confirmed_child_result(attempt)
        if not attempt_can_resend(attempt):
            raise DeliveryResendConflict("attempt_not_resendable")
        document, content = _validate_release_locked(
            order,
            attempt.file_reference.reference,
            attempt.version,
            attempt.recipient_telegram_id,
            historical=True,
        )
        document_path = content
        checker = membership_check or require_channel_membership
        try:
            checker(order.customer.telegram_id)
        except ChannelMembershipRequired:
            raise DeliveryWaitingForMembership() from None
        except MembershipCheckUnavailable:
            raise DeliveryMembershipUnavailable() from None
        recipient = attempt.recipient_telegram_id
        new_attempt = _begin_attempt(
            order=order,
            document=document,
            work_id=attempt.work_id,
            version=document.version,
            recipient=recipient,
            kind="resend",
            source_attempt_id=attempt.pk,
        )
        source_attempt_id = attempt.pk
        order_reference = order.reference
    send_result = _send_document(
        telegram,
        recipient=recipient,
        filename=f"{order_reference}.zip",
        document=document,
        path=document_path,
    )
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .select_related("customer")
            .filter(pk=order_id)
            .first()
        )
        attempt = (
            DeliveryAttempt.objects.select_for_update()
            .filter(pk=source_attempt_id)
            .first()
        )
        locked_attempt = (
            DeliveryAttempt.objects.select_for_update()
            .filter(pk=new_attempt.pk)
            .first()
        )
        if (
            order is None
            or attempt is None
            or locked_attempt is None
            or locked_attempt.status != "in_flight"
        ):
            error = DeliveryUncertain("telegram_outcome_uncertain")
        else:
            send, failure = _apply_attempt_result_locked(
                locked_attempt, order, send_result
            )
            if failure is not None:
                error = failure
            else:
                ManagerAction.objects.create(
                    manager=actor,
                    target_type="delivery_attempt",
                    target_id=str(attempt.pk),
                    operation="resend_delivery_attempt",
                    correlation_key=correlation_key,
                    reason=reason,
                    before={
                        "order_reference": order.reference,
                        "attempt_id": attempt.pk,
                        "version": attempt.version,
                        "status": attempt.status,
                    },
                    after={
                        "order_reference": order.reference,
                        "attempt_id": locked_attempt.pk,
                        "version": locked_attempt.version,
                        "status": locked_attempt.status,
                        "message_id": locked_attempt.message_id,
                        "sent_at": locked_attempt.sent_at.isoformat(),
                    },
                )
                if attempt.work_id is not None:
                    work = (
                        OutboxWork.objects.select_for_update()
                        .filter(pk=attempt.work_id)
                        .first()
                    )
                    if (
                        work is not None
                        and work.completed_at is None
                        and work.status
                        in {
                            "uncertain",
                            "pending",
                            "waiting_for_membership",
                        }
                    ):
                        work.status = "completed"
                        work.outcome = {
                            "state": "succeeded",
                            "action": "send_document",
                            "version": locked_attempt.version,
                            "recipient_telegram_id": (
                                locked_attempt.recipient_telegram_id
                            ),
                            "message_id": locked_attempt.message_id,
                            "sent_at": locked_attempt.sent_at.isoformat(),
                        }
                        work.attempt_count += 1
                        work.failure_reason = ""
                        work.completed_at = now
                        work.lease_expires_at = None
                        work.claim_token = None
                        work.save(
                            update_fields=[
                                "status",
                                "outcome",
                                "attempt_count",
                                "failure_reason",
                                "completed_at",
                                "lease_expires_at",
                                "claim_token",
                            ]
                        )
                result = DeliveryResult(send, send_result["response"])
    if error is not None:
        raise error
    return result


def _retrieve_archive(document, *, telegram=None, now=None):
    from outbox import clock
    from outbox import worker as outbox_worker
    from outbox.worker import process_outbox_work

    order = document.order
    if document.purpose == "":
        return {"status": "ignored"}
    if DocumentDeletion.objects.filter(file_reference=document).exists():
        raise OrderFileUnavailable("document_deleted")
    if document.purpose not in DELIVERY_ARCHIVE_PURPOSES:
        raise OrderFileUnavailable("release_ineligible")
    if order.state not in DELIVERY_ELIGIBLE_STATES:
        raise OrderFileUnavailable("release_ineligible")
    work = (
        OutboxWork.objects.filter(
            work_type="file_release",
            payload__order_reference=order.reference,
            payload__document_reference=document.reference,
        )
        .order_by("-id")
        .first()
    )
    if unresolved_attempts(
        order=order, document=document, version=document.version
    ).exists():
        raise OrderFileSendPending("telegram_outcome_uncertain")
    if work is not None and work.completed_at is None:
        result = process_outbox_work(
            work.id,
            telegram=telegram or TelegramAdapter(),
            now=now or clock.now(),
        )
        reason = result.failure_reason
        if not reason and isinstance(result.outcome, dict):
            reason = result.outcome.get("reason", "")
        if result.status == "completed":
            return {"status": "delivered"}
        if result.status == "waiting_for_membership":
            raise DeliveryWaitingForMembership()
        if reason == "membership_check_unavailable":
            raise DeliveryMembershipUnavailable()
        if result.status == "skipped":
            raise OrderFileUnavailable(reason or "release_ineligible")
        if result.status in {"pending", "exhausted"}:
            if not reason:
                return {"status": "pending"}
            if reason in {"release_archive_unavailable", "document_unavailable"}:
                raise OrderFileUnavailable(reason)
            raise OrderFileSendPending(reason)
        if result.status == "uncertain":
            raise OrderFileSendPending(
                reason or "telegram_outcome_uncertain"
            )
        return {"status": result.status}
    if DeliverySend.objects.filter(
        order=order, file_reference=document
    ).exists():
        try:
            deliver_order_archive(
                order_reference=order.reference,
                document_reference=document.reference,
                target_version=document.version,
                recipient_telegram_id=order.customer.telegram_id,
                work=None,
                telegram=telegram or TelegramAdapter(),
                now=now or clock.now(),
                kind="redelivery",
                membership_check=getattr(
                    outbox_worker, "require_channel_membership", None
                ),
            )
        except DeliveryRejected as error:
            raise OrderFileUnavailable(error.reason) from None
        except DeliveryDeferred as error:
            raise OrderFileUnavailable(error.reason) from None
        except DeliveryWaitingForMembership:
            raise
        except DeliveryMembershipUnavailable:
            raise
        except DeliveryUncertain as error:
            raise OrderFileSendPending(error.reason) from None
        except TelegramError as error:
            raise OrderFileSendPending(
                error.reason or "telegram_failure"
            ) from None
        return {"status": "delivered"}
    if work is None:
        raise OrderFileUnavailable("release_ineligible")
    reason = work.failure_reason
    if not reason and isinstance(work.outcome, dict):
        reason = work.outcome.get("reason", "")
    if work.status == "skipped":
        raise OrderFileUnavailable(reason or "release_ineligible")
    raise OrderFileUnavailable("release_ineligible")


def retrieve_order_archive(
    customer, order_reference, file_reference, *, telegram=None, now=None
):
    document = (
        FileReference.objects.select_related("order")
        .filter(
            order__customer=customer,
            order__reference=order_reference,
            reference=file_reference,
        )
        .first()
    )
    if document is None:
        raise OrderFileNotFound()
    return _retrieve_archive(document, telegram=telegram, now=now)


def retrieve_order_archive_by_id(
    customer, archive_id, *, telegram=None, now=None
):
    document = (
        FileReference.objects.select_related("order")
        .filter(pk=archive_id, order__customer=customer)
        .first()
    )
    if document is None:
        raise OrderFileNotFound()
    return _retrieve_archive(document, telegram=telegram, now=now)
