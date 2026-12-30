from zoneinfo import ZoneInfo

from catalog.models import Degree
from orders.models import (
    FileReference,
    IntakeAnswer,
    IntakeDraft,
    Order,
    SyntheticDataConsent,
)

TEHRAN_TZ = ZoneInfo("Asia/Tehran")
PERSIAN_DIGITS = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")

STATE_LABELS = {
    "intake": "در حال تکمیل اطلاعات",
    "awaiting_selection": "در انتظار انتخاب",
    "awaiting_deposit": "در انتظار پیش‌پرداخت",
    "awaiting_review": "در انتظار بررسی",
    "accepted": "پذیرفته‌شده",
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


def format_tehran_datetime(instant):
    local = instant.astimezone(TEHRAN_TZ)
    jy, jm, jd = _solar_hijri(local.year, local.month, local.day)
    return _persian_digits(
        f"{jy:04d}/{jm:02d}/{jd:02d} {local.hour:02d}:{local.minute:02d}"
    )


def _persian_digits(value):
    return value.translate(PERSIAN_DIGITS)


def intake_is_complete(order):
    draft = IntakeDraft.objects.filter(order=order).first()
    if draft is None:
        return bool(order.intake_completed)
    if draft.status != "completed":
        return False
    answers = dict(
        IntakeAnswer.objects.filter(draft=draft).values_list("field", "value")
    )

    def has_text(field):
        value = answers.get(field)
        return isinstance(value, str) and bool(value.strip())

    def has_file(field, purpose=None):
        value = answers.get(field)
        if not isinstance(value, str) or not value.strip():
            return False
        return FileReference.objects.filter(
            order=order,
            reference=value.strip(),
            purpose=purpose or field,
            available=True,
        ).exists()

    def has_degree():
        value = answers.get("degree")
        if not isinstance(value, str) or not value.strip():
            return False
        degree = (
            Degree.objects.filter(key=value.strip()).first()
            or Degree.objects.filter(title=value.strip()).first()
        )
        return degree is not None and order.degree_id == degree.pk

    def has_study_type():
        from orders.intake import STUDY_TYPES

        value = answers.get("study_type")
        if not isinstance(value, str):
            return False
        allowed = {
            choice for key, label in STUDY_TYPES for choice in (key, label)
        }
        return value.strip() in allowed

    def has_comments():
        return has_text("comments") or has_file("comments_file", "comments")

    if order.offering == "thesis_proposal":
        return (
            has_text("university")
            and has_degree()
            and has_text("major")
            and has_text("title")
            and has_study_type()
            and has_text("student")
            and has_text("supervisors")
        )
    if order.offering == "research_proposal":
        return (
            has_text("university")
            and has_text("title")
            and has_study_type()
            and has_text("main_researcher")
        )
    if order.offering == "proposal_editing":
        return has_file("proposal") and has_comments()
    if order.offering == "thesis_editing":
        return has_file("thesis") and has_comments()
    if order.offering == "paper":
        return answers.get("source_type") in {
            "thesis",
            "research_project",
        } and has_file("source")
    if order.offering == "thesis":
        if not (
            has_text("university")
            and has_degree()
            and has_text("major")
            and has_file("proposal")
        ):
            return False
        findings = answers.get("findings")
        if findings == "yes":
            return has_file("findings_file")
        if findings != "no":
            return False
        data = answers.get("data")
        if data == "yes":
            return has_file("data_file")
        if data != "no":
            return False
        return answers.get("consent") == "yes" and (
            SyntheticDataConsent.objects.filter(
                order=order, customer_id=order.customer_id
            ).exists()
        )
    return False


def title_is_editable(order):
    return order.state == "awaiting_review" and order.offering == "thesis_proposal"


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
    if order.state == "ready_for_final_payment":
        buttons.append(
            {
                "text": "پرداخت تسویه‌حساب",
                "action": f"pay:final_payment:{order.reference}",
            }
        )
    if buttons:
        detail["buttons"] = buttons
    return detail
