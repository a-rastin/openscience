import re
from datetime import datetime, timedelta, timezone as datetime_timezone
from zoneinfo import ZoneInfo

from django.db import IntegrityError, transaction

from access.conversation import clear_conversation_prompts
from access.models import MutationRetry
from audit.models import ManagerAction
from audit.redaction import normalize_reason
from orders.intake import intake_missing_step, intake_view
from orders.models import (
    DELIVERY_ARCHIVE_PURPOSES,
    FileReference,
    IntakeAnswer,
    IntakeDraft,
    Order,
    TitleEditPrompt,
)
from outbox import clock
from outbox.notifications import commit_optional_notification
from outbox.services import commit_obligation

TEHRAN_TZ = ZoneInfo("Asia/Tehran")
PERSIAN_DIGITS = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")
_ASCII_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
_SOLAR_DATETIME_PATTERN = re.compile(
    r"(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?"
)

STATE_LABELS = {
    "intake": "در حال تکمیل اطلاعات",
    "awaiting_selection": "در انتظار انتخاب",
    "awaiting_deposit": "در انتظار پیش‌پرداخت",
    "awaiting_review": "در انتظار بررسی",
    "accepted": "پذیرفته‌شده",
    "declined": "ردشده",
    "ready_for_final_payment": "آماده تسویه‌حساب",
    "paid_awaiting_delivery": "پرداخت‌شده، در انتظار تحویل",
    "delivered": "تحویل‌شده",
}


def _solar_hijri(year, month, day):
    leap_months = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]
    gy2 = year + 1 if month > 2 else year
    days = (
        355666
        + 365 * year
        + (gy2 + 3) // 4
        - (gy2 + 99) // 100
        + (gy2 + 399) // 400
        + day
        + leap_months[month - 1]
    )
    jy = -1595 + 33 * (days // 12053)
    days %= 12053
    jy += 4 * (days // 1461)
    days %= 1461
    if days > 365:
        jy += (days - 1) // 365
        days = (days - 1) % 365
    if days < 186:
        jm = 1 + days // 31
        jd = 1 + days % 31
    else:
        jm = 7 + (days - 186) // 30
        jd = 1 + (days - 186) % 30
    return jy, jm, jd


def _gregorian(jy, jm, jd):
    jy += 1595
    days = (
        -355668
        + 365 * jy
        + (jy // 33) * 8
        + ((jy % 33) + 3) // 4
        + jd
    )
    if jm < 7:
        days += (jm - 1) * 31
    else:
        days += (jm - 1) * 30 + 6
    gy = 400 * (days // 146097)
    days %= 146097
    if days > 36524:
        days -= 1
        gy += 100 * (days // 36524)
        days %= 36524
        if days >= 365:
            days += 1
    gy += 4 * (days // 1461)
    days %= 1461
    if days > 365:
        gy += (days - 1) // 365
        days = (days - 1) % 365
    gd = days + 1
    month_starts = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]
    if (gy % 4 == 0 and gy % 100 != 0) or gy % 400 == 0:
        month_starts = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335]
    gm = 1
    while gm < 12 and gd > month_starts[gm]:
        gm += 1
    gd -= month_starts[gm - 1]
    return gy, gm, gd


def parse_tehran_datetime(value):
    text = value.strip().translate(_ASCII_DIGITS)
    match = _SOLAR_DATETIME_PATTERN.fullmatch(text)
    if match is None:
        raise ValueError("invalid Tehran Solar Hijri datetime")
    jy, jm, jd, hour, minute, second = (
        int(part) if part is not None else 0 for part in match.groups()
    )
    if not 1 <= jm <= 12 or hour > 23 or minute > 59 or second > 59:
        raise ValueError("invalid Tehran Solar Hijri datetime")
    gy, gm, gd = _gregorian(jy, jm, jd)
    if _solar_hijri(gy, gm, gd) != (jy, jm, jd):
        raise ValueError("invalid Tehran Solar Hijri datetime")
    local = datetime(
        gy, gm, gd, hour, minute, second, tzinfo=TEHRAN_TZ
    )
    return local.astimezone(datetime_timezone.utc)


def format_tehran_datetime(instant, *, include_seconds=False):
    local = instant.astimezone(TEHRAN_TZ)
    jy, jm, jd = _solar_hijri(local.year, local.month, local.day)
    timespec = "seconds" if include_seconds and local.second else "minutes"
    time = local.time().isoformat(timespec=timespec)
    return _persian_digits(f"{jy:04d}/{jm:02d}/{jd:02d} {time}")


def _persian_digits(value):
    return value.translate(PERSIAN_DIGITS)


def intake_is_complete(order):
    draft = IntakeDraft.objects.select_related("order").filter(order=order).first()
    if draft is None:
        return bool(order.intake_completed)
    return draft.status == "completed" and intake_missing_step(draft) is None


EDITABLE_TITLE_STATES = {
    "intake",
    "awaiting_selection",
    "awaiting_deposit",
    "awaiting_review",
}


def title_is_editable(order):
    if (
        order.offering != "thesis_proposal"
        or order.state not in EDITABLE_TITLE_STATES
    ):
        return False
    return not IntakeDraft.objects.filter(
        order=order, status="discarded"
    ).exists()


def customer_order_history(customer):
    return Order.objects.filter(customer=customer).order_by(
        "-created_at", "-id"
    )


def order_detail(customer, reference):
    order = Order.objects.filter(customer=customer, reference=reference).first()
    if order is None:
        return None
    deposit_settled = order.state not in {
        "intake",
        "awaiting_selection",
        "awaiting_deposit",
    }
    final_payment_settled = order.state in {"paid_awaiting_delivery", "delivered"}
    lines = [
        "جزئیات سفارش",
        f"عنوان: {order.title}",
        f"پژوهشگر: {order.researcher_name}",
        f"وضعیت: {STATE_LABELS.get(order.state, order.state)}",
        f"پیش‌پرداخت: {'تسویه‌شده' if deposit_settled else 'پرداخت‌نشده'}",
        f"تسویه‌حساب: {'تسویه‌شده' if final_payment_settled else 'پرداخت‌نشده'}",
    ]
    if order.accepted_at is not None and order.due_at is not None:
        lines.append(f"مهلت تحویل: {format_tehran_datetime(order.due_at)}")
    if order.revision_confirmed_at is not None and order.revision_due_at is not None:
        lines.append(f"مهلت اصلاحیه: {format_tehran_datetime(order.revision_due_at)}")
    if order.state == "declined":
        from outbox.refunds import refund_progress

        progress = refund_progress(order.reference)
        if progress["complete"]:
            lines.append(
                f"بازپرداخت: تکمیل‌شده ({progress['total']} استار)"
            )
        elif progress["total"]:
            lines.append(
                f"بازپرداخت: در انتظار (باقیمانده {progress['remaining']} استار)"
            )
        else:
            lines.append("بازپرداخت: در انتظار")
    from revisions.models import OPEN_REVISION_STATUSES, Revision
    from revisions.services import revision_text_preview

    open_revision = (
        Revision.objects.filter(order=order, status__in=OPEN_REVISION_STATUSES)
        .order_by("-id")
        .first()
    )
    if open_revision is not None:
        revision_labels = {
            "awaiting_fee": "در انتظار پرداخت هزینه",
            "awaiting_confirmation": "در انتظار تأیید مدیر",
            "confirmed": "در حال انجام",
        }
        lines.append(
            "اصلاحیه: "
            f"{revision_labels.get(open_revision.status, open_revision.status)}\n"
            f"کد اصلاحیه: {open_revision.reference}"
        )
        if open_revision.request_text:
            lines.append(
                f"درخواست: {revision_text_preview(open_revision.request_text)}"
            )
        elif open_revision.document_reference:
            lines.append("درخواست: فایل Word")
    detail = {
        "view": "order_detail",
        "message": "\n".join(lines),
        "order": {
            "reference": order.reference,
            "title": order.title,
            "researcher_name": order.researcher_name,
            "version": order.version,
        },
    }
    buttons = []
    if title_is_editable(order):
        buttons.append(
            {
                "text": "ویرایش عنوان",
                "action": f"edit_title:{order.reference}:{order.version}",
            }
        )
    if order.state == "awaiting_deposit":
        buttons.append(
            {
                "text": "پرداخت پیش‌پرداخت",
                "action": f"pay:deposit:{order.reference}",
            }
        )
    if order.state == "ready_for_final_payment":
        buttons.append(
            {
                "text": "پرداخت تسویه‌حساب",
                "action": f"pay:final_payment:{order.reference}",
            }
        )
    if order.state in {"paid_awaiting_delivery", "delivered"}:
        archives = FileReference.objects.filter(
            order=order,
            available=True,
            purpose__in=DELIVERY_ARCHIVE_PURPOSES,
        ).order_by("version", "id")
        for archive in archives:
            buttons.append(
                {
                    "text": "دریافت فایل",
                    "action": f"file:{archive.pk}",
                }
            )
    if open_revision is not None:
        if open_revision.request_text:
            buttons.append(
                {
                    "text": "مشاهده متن کامل درخواست",
                    "action": f"revision:view:{open_revision.reference}",
                }
            )
        if open_revision.status in {
            "awaiting_fee",
            "awaiting_confirmation",
        }:
            buttons.append(
                {
                    "text": "ویرایش درخواست اصلاحیه",
                    "action": (
                        f"revision:amend:{order.reference}:"
                        f"{open_revision.reference}:"
                        f"{open_revision.version}"
                    ),
                }
            )
        if open_revision.status == "awaiting_fee":
            buttons.append(
                {
                    "text": "پرداخت هزینه اصلاحیه",
                    "action": f"pay:revision_fee:{open_revision.reference}",
                }
            )
    elif order.state == "delivered":
        from orders.delivery import first_confirmed_original_delivery

        if first_confirmed_original_delivery(order) is not None:
            buttons.append(
                {
                    "text": "درخواست اصلاحیه",
                    "action": f"revision:start:{order.reference}",
                }
            )
    if buttons:
        detail["buttons"] = buttons
    return detail


class TitleEditError(Exception):
    pass


class TitleEditNotFound(TitleEditError):
    pass


class TitleEditInvalid(TitleEditError):
    pass


class TitleEditLocked(TitleEditError):
    def __init__(self, order):
        super().__init__("title_locked")
        self.order = order


class TitleEditConflict(TitleEditError):
    def __init__(self, order):
        super().__init__("order_version_conflict")
        self.order = order


class TitleEditRetryConflict(TitleEditError):
    pass


TITLE_EDIT_PROMPT_MESSAGE = "عنوان جدید پروپوزال خود را وارد کنید"


def _validate_title(title):
    if not isinstance(title, str) or not title.strip() or len(title) > 255:
        raise TitleEditInvalid()


def begin_title_edit_prompt(customer, reference, version):
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .filter(customer=customer, reference=reference)
            .first()
        )
        if order is None:
            raise TitleEditNotFound()
        if not title_is_editable(order):
            raise TitleEditLocked(order)
        if order.version != version:
            raise TitleEditConflict(order)
        clear_conversation_prompts(customer)
        TitleEditPrompt.objects.update_or_create(
            customer=customer,
            defaults={"order": order, "version": version},
        )
    return {
        "view": "title_edit_prompt",
        "message": TITLE_EDIT_PROMPT_MESSAGE,
        "buttons": [
            {
                "text": "بازگشت به سفارش",
                "action": f"order:{order.reference}",
            }
        ],
    }


def edit_order_title(
    customer,
    reference,
    version,
    title,
    *,
    retry_key,
    return_to_intake=False,
):
    _validate_title(title)
    mutation_input = {
        "reference": reference,
        "version": version,
        "title": title,
    }
    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .filter(customer=customer, reference=reference)
                .first()
            )
            if order is None:
                raise TitleEditNotFound()
            existing = MutationRetry.objects.filter(
                customer=customer,
                action="edit_title",
                retry_key=retry_key,
            ).first()
            if existing is not None:
                if existing.input != mutation_input:
                    raise TitleEditRetryConflict()
                TitleEditPrompt.objects.filter(customer=customer).delete()
                return existing.result
            if not title_is_editable(order):
                raise TitleEditLocked(order)
            if order.version != version:
                raise TitleEditConflict(order)
            order.title = title
            order.version += 1
            order.save(update_fields=["title", "version"])
            draft = IntakeDraft.objects.filter(order=order).first()
            if draft is not None:
                IntakeAnswer.objects.update_or_create(
                    draft=draft,
                    field="title",
                    defaults={"value": title},
                )
            work = commit_optional_notification(
                effect_key=(
                    f"notification:title_edit:"
                    f"{order.reference}:v{order.version}"
                ),
                target_version=order.version,
                payload={
                    "order_reference": order.reference,
                    "customer_id": customer.id,
                    "telegram_id": customer.telegram_id,
                    "text": (
                        f"عنوان سفارش شما به «{order.title}» "
                        "به‌روزرسانی شد."
                    ),
                },
            )
            pending_work_ids = [work.id] if work is not None else []
            if (
                return_to_intake
                and draft is not None
                and draft.status == "active"
            ):
                result = {
                    **intake_view(draft),
                    "pending_work_ids": pending_work_ids,
                }
            else:
                result = {
                    **order_detail(customer, reference),
                    "pending_work_ids": pending_work_ids,
                }
            MutationRetry.objects.create(
                customer=customer,
                action="edit_title",
                retry_key=retry_key,
                input=mutation_input,
                result=result,
                result_status=200,
                pending_work_ids=pending_work_ids,
            )
            clear_conversation_prompts(customer)
            return result
    except IntegrityError:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="edit_title",
            retry_key=retry_key,
        ).first()
        if existing is None:
            raise
        if existing.input != mutation_input:
            raise TitleEditRetryConflict()
        return existing.result


def submit_title_edit_prompt(customer, title, *, retry_key):
    prompt = (
        TitleEditPrompt.objects.select_related("order")
        .filter(customer=customer)
        .first()
    )
    if prompt is None:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="edit_title",
            retry_key=retry_key,
        ).first()
        if existing is None:
            return None
        if existing.input.get("title") != title:
            raise TitleEditRetryConflict()
        return existing.result
    return edit_order_title(
        customer,
        prompt.order.reference,
        prompt.version,
        title,
        retry_key=retry_key,
        return_to_intake=True,
    )


class OrderAcceptanceError(Exception):
    pass


class OrderAcceptanceNotFound(OrderAcceptanceError):
    pass


class OrderAcceptanceUnavailable(OrderAcceptanceError):
    def __init__(self, order, reason="not_awaiting_review"):
        super().__init__(reason)
        self.order = order
        self.reason = reason


class OrderAcceptanceStale(OrderAcceptanceError):
    def __init__(self, order):
        super().__init__("order_version_conflict")
        self.order = order


class OrderAcceptanceRetryConflict(OrderAcceptanceError):
    pass


def _acceptance_matches(existing, order, actor, reviewed_version, reason):
    return (
        existing.manager_id == actor.pk
        and existing.target_type == "order"
        and existing.target_id == str(order.pk)
        and existing.operation == "accept_order"
        and existing.before.get("version") == reviewed_version
        and existing.reason == reason
    )


class OrderDeclineError(Exception):
    pass


class OrderDeclineNotFound(OrderDeclineError):
    pass


class OrderDeclineUnavailable(OrderDeclineError):
    def __init__(self, order, reason="not_awaiting_review"):
        super().__init__(reason)
        self.order = order
        self.reason = reason


class OrderDeclineStale(OrderDeclineError):
    def __init__(self, order):
        super().__init__("order_version_conflict")
        self.order = order


class OrderDeclineRetryConflict(OrderDeclineError):
    pass


def _decline_matches(existing, order, actor, reviewed_version, reason):
    return (
        existing.manager_id == actor.pk
        and existing.target_type == "order"
        and existing.target_id == str(order.pk)
        and existing.operation == "decline_order"
        and existing.before.get("version") == reviewed_version
        and existing.reason == reason
    )


def _commit_deposit_refund(order, obligation, *, target_version):
    from outbox.models import RefundPortion
    from payments.models import PaymentAttempt, PaymentReceipt
    from wallet.models import WalletAllocation

    attempts = list(
        PaymentAttempt.objects.filter(
            obligation=obligation, status="settled"
        ).order_by("id")
    )
    attempt_references = [attempt.reference for attempt in attempts]
    allocations = (
        list(
            WalletAllocation.objects.filter(
                attempt_reference__in=attempt_references,
                status="spent",
            ).order_by("id")
        )
        if attempt_references
        else []
    )
    receipt = (
        PaymentReceipt.objects.filter(obligation=obligation)
        .order_by("id")
        .first()
    )
    specs = []
    for allocation in allocations:
        specs.append(
            {
                "portion_key": f"allocation:{allocation.pk}",
                "source": "wallet_allocation",
                "wallet_allocation_id": allocation.pk,
                "amount": allocation.amount,
            }
        )
    if receipt is not None:
        specs.append(
            {
                "portion_key": f"receipt:{receipt.pk}",
                "source": "telegram_receipt",
                "payment_receipt_id": receipt.pk,
                "telegram_payment_charge_id": receipt.telegram_payment_charge_id,
                "amount": receipt.amount,
            }
        )
    payload = {
        "order_reference": order.reference,
        "telegram_id": order.customer.telegram_id,
        "deposit_obligation_id": obligation.pk,
        "deposit_amount": obligation.amount,
        "portions": specs,
    }
    work = commit_obligation(
        work_type="refund",
        effect_key=f"refund:{order.reference}:v{target_version}",
        target_version=target_version,
        payload=payload,
    )
    for spec in specs:
        RefundPortion.objects.get_or_create(
            work=work,
            portion_key=spec["portion_key"],
            defaults={
                "amount": spec["amount"],
                "telegram_payment_charge_id": spec.get(
                    "telegram_payment_charge_id", ""
                ),
                "wallet_allocation_id": spec.get("wallet_allocation_id"),
                "payment_receipt_id": spec.get("payment_receipt_id"),
            },
        )
    return work


def decline_order(
    order_id, *, reviewed_version, actor, correlation_key, reason=""
):
    reason = normalize_reason(reason)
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
    from payments.models import PaymentObligation
    from quotes.models import Quote

    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .select_related("customer")
                .filter(pk=order_id)
                .first()
            )
            if order is None:
                raise OrderDeclineNotFound()
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing is not None:
                if not _decline_matches(
                    existing, order, actor, reviewed_version, reason
                ):
                    raise OrderDeclineRetryConflict()
                return order
            if order.state != "awaiting_review":
                raise OrderDeclineUnavailable(order)
            quote = Quote.objects.filter(order=order).first()
            obligation = (
                PaymentObligation.objects.filter(
                    quote=quote, kind="deposit", status="paid"
                ).first()
                if quote is not None
                else None
            )
            if obligation is None:
                raise OrderDeclineUnavailable(order, "deposit_unpaid")
            if order.version != reviewed_version:
                raise OrderDeclineStale(order)
            previous_version = order.version
            order.state = "declined"
            order.version = previous_version + 1
            order.save(update_fields=["state", "version"])
            TitleEditPrompt.objects.filter(order=order).delete()
            work = _commit_deposit_refund(
                order, obligation, target_version=order.version
            )
            ManagerAction.objects.create(
                manager=actor,
                target_type="order",
                target_id=str(order.pk),
                operation="decline_order",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "state": "awaiting_review",
                    "version": previous_version,
                    "order_reference": order.reference,
                    "title": order.title,
                },
                after={
                    "state": order.state,
                    "version": order.version,
                    "order_reference": order.reference,
                    "refund_effect_key": work.effect_key,
                },
            )
            return order
    except IntegrityError:
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is None:
            raise
        order = Order.objects.filter(pk=order_id).first()
        if order is None or not _decline_matches(
            existing, order, actor, reviewed_version, reason
        ):
            raise OrderDeclineRetryConflict()
        return order


class OrderReadinessError(Exception):
    pass


class OrderReadinessNotFound(OrderReadinessError):
    pass


class OrderReadinessUnauthorized(OrderReadinessError):
    pass


class OrderReadinessUnavailable(OrderReadinessError):
    def __init__(self, order, reason="not_accepted"):
        super().__init__(reason)
        self.order = order
        self.reason = reason


class OrderReadinessStale(OrderReadinessError):
    def __init__(self, order):
        super().__init__("order_version_conflict")
        self.order = order


class OrderReadinessRetryConflict(OrderReadinessError):
    pass


def _readiness_authorized(actor):
    return (
        getattr(actor, "is_authenticated", False)
        and getattr(actor, "is_active", False)
        and getattr(actor, "is_staff", False)
        and actor.has_perm("orders.change_order")
    )


def _readiness_matches(existing, order, actor, reviewed_version, reason):
    return (
        existing.manager_id == actor.pk
        and existing.target_type == "order"
        and existing.target_id == str(order.pk)
        and existing.operation == "mark_order_ready"
        and existing.before.get("version") == reviewed_version
        and existing.reason == reason
    )


def readiness_notice_text(order):
    return (
        f"فایل‌های سفارش {order.reference} آماده است. "
        "اکنون می‌توانید تسویه‌حساب را پرداخت کنید."
    )


def mark_order_ready(
    order_id, *, reviewed_version, actor, correlation_key, reason=""
):
    reason = normalize_reason(reason)
    if not _readiness_authorized(actor):
        raise OrderReadinessUnauthorized()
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
    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .select_related("customer")
                .filter(pk=order_id)
                .first()
            )
            if order is None:
                raise OrderReadinessNotFound()
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing is not None:
                if not _readiness_matches(
                    existing, order, actor, reviewed_version, reason
                ):
                    raise OrderReadinessRetryConflict()
                return order
            if order.state != "accepted":
                raise OrderReadinessUnavailable(order, "not_accepted")
            if order.version != reviewed_version:
                raise OrderReadinessStale(order)
            archive = (
                FileReference.objects.filter(
                    order=order,
                    purpose__in=DELIVERY_ARCHIVE_PURPOSES,
                    revision__isnull=True,
                    available=True,
                )
                .order_by("-id")
                .first()
            )
            if archive is None:
                raise OrderReadinessUnavailable(order, "archive_unavailable")
            previous_state = order.state
            order.state = "ready_for_final_payment"
            order.save(update_fields=["state"])
            work = commit_obligation(
                work_type="notification",
                effect_key=f"notification:order_ready:{order.reference}",
                target_version=order.version,
                payload={
                    "order_reference": order.reference,
                    "customer_id": order.customer_id,
                    "telegram_id": order.customer.telegram_id,
                    "text": readiness_notice_text(order),
                },
            )
            ManagerAction.objects.create(
                manager=actor,
                target_type="order",
                target_id=str(order.pk),
                operation="mark_order_ready",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "state": previous_state,
                    "version": order.version,
                    "order_reference": order.reference,
                    "archive_reference": archive.reference,
                    "archive_version": archive.version,
                },
                after={
                    "state": order.state,
                    "version": order.version,
                    "order_reference": order.reference,
                    "archive_reference": archive.reference,
                    "archive_version": archive.version,
                    "notice_effect_key": work.effect_key,
                },
            )
            return order
    except IntegrityError:
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is None:
            raise
        order = Order.objects.filter(pk=order_id).first()
        if order is None or not _readiness_matches(
            existing, order, actor, reviewed_version, reason
        ):
            raise OrderReadinessRetryConflict()
        return order


def accept_order(
    order_id, *, reviewed_version, actor, correlation_key, reason=""
):
    reason = normalize_reason(reason)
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
        raise ValueError("correlation_key must be a non-empty string up to 64 characters")
    from payments.models import PaymentObligation
    from quotes.models import Quote

    try:
        with transaction.atomic():
            order = (
                Order.objects.select_for_update()
                .filter(pk=order_id)
                .first()
            )
            if order is None:
                raise OrderAcceptanceNotFound()
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing is not None:
                if not _acceptance_matches(
                    existing, order, actor, reviewed_version, reason
                ):
                    raise OrderAcceptanceRetryConflict()
                return order
            if order.state != "awaiting_review":
                raise OrderAcceptanceUnavailable(order)
            quote = Quote.objects.filter(order=order).first()
            if quote is None or not PaymentObligation.objects.filter(
                quote=quote, kind="deposit", status="paid"
            ).exists():
                raise OrderAcceptanceUnavailable(order, "deposit_unpaid")
            if order.version != reviewed_version:
                raise OrderAcceptanceStale(order)
            current = clock.now().astimezone(datetime_timezone.utc)
            due = current + timedelta(days=quote.duration)
            previous_version = order.version
            order.state = "accepted"
            order.version = previous_version + 1
            order.accepted_at = current
            order.due_at = due
            order.save(
                update_fields=[
                    "state",
                    "version",
                    "accepted_at",
                    "due_at",
                ]
            )
            TitleEditPrompt.objects.filter(order=order).delete()
            ManagerAction.objects.create(
                manager=actor,
                target_type="order",
                target_id=str(order.pk),
                operation="accept_order",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "state": "awaiting_review",
                    "version": previous_version,
                    "order_reference": order.reference,
                    "title": order.title,
                },
                after={
                    "state": order.state,
                    "version": order.version,
                    "order_reference": order.reference,
                    "accepted_at": current.isoformat(),
                    "due_at": due.isoformat(),
                    "duration_days": quote.duration,
                },
            )
            return order
    except IntegrityError:
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is None:
            raise
        order = Order.objects.filter(pk=order_id).first()
        if order is None or not _acceptance_matches(
            existing, order, actor, reviewed_version, reason
        ):
            raise OrderAcceptanceRetryConflict()
        return order
