import json
import secrets
import time
from collections.abc import Mapping

from django.conf import settings
from django.db.models import Q
from rest_framework.exceptions import APIException, ParseError
from rest_framework.response import Response
from rest_framework.views import APIView

from access.authentication import BotCredentialsAuthentication
from access.chat import require_private_chat
from access.conversation import clear_conversation_prompts
from access.customers import parse_telegram_sender_id, resolve_customer
from access.inbox import receive_and_process
from access.membership import (
    ChannelMembershipRequired,
    MembershipCheckUnavailable,
    require_channel_membership,
)
from access.models import Configuration, MutationRetry, OrderHistoryCursor
from catalog.models import Offering
from catalog.services import prices_view
from orders.intake import (
    IntakeInProgress,
    IntakeNotFound,
    IntakeRetryConflict,
    IntakeStale,
    IntakeStepMismatch,
    InvalidAnswer,
    InvalidOffering,
    answer_active_intake,
    answer_intake,
    discard_intake,
    resume_intake,
    start_intake,
)
from orders import delivery as deliveries
from orders.models import (
    DeliverySend,
    FileReference,
    IntakeDraft,
    Order,
    TitleEditPrompt,
)
from orders.services import (
    STATE_LABELS,
    TitleEditConflict,
    TitleEditInvalid,
    TitleEditLocked,
    TitleEditNotFound,
    TitleEditRetryConflict,
    begin_title_edit_prompt,
    edit_order_title,
    format_tehran_datetime,
    order_detail,
    submit_title_edit_prompt,
)
from payments import services as payments
from quotes import services as quotes
from referrals import services as referrals
from revisions import services as revisions
from wallet.redemptions import (
    WalletRetryConflict,
    begin_wallet_redemption,
    has_wallet_redemption_prompt,
    redeem_wallet_code,
)
from wallet.services import wallet_view

MENU_BUTTONS = [
    {"text": "فروشگاه", "action": "view:shop"},
    {"text": "سفارش‌های من", "action": "view:order_history"},
    {"text": "کیف پول", "action": "view:wallet"},
    {"text": "قیمت‌ها", "action": "view:prices"},
    {"text": "دعوت‌ها", "action": "view:invitations"},
    {"text": "آمار دعوت", "action": "view:statistics"},
    {"text": "شرایط استفاده", "action": "view:terms"},
    {"text": "پشتیبانی", "action": "view:support"},
]
VIEW_MESSAGES = {
    "shop": "فروشگاه",
    "order_history": "سفارش‌های من",
    "wallet": "کیف پول",
    "prices": "قیمت‌ها",
}
COMMAND_VIEWS = {
    "/purchase": "shop",
    "/subscriptions": "order_history",
    "/wallet": "wallet",
    "/price": "prices",
    "/terms": "terms",
    "/support": "support",
}


ORDER_HISTORY_PAGE_SIZE = 10


def _encode_order_history_cursor(customer, order):
    return OrderHistoryCursor.objects.create(
        token=secrets.token_urlsafe(16),
        customer=customer,
        created_at=order.created_at,
        order_id=order.pk,
    ).token


def _decode_order_history_cursor(customer, cursor):
    entry = OrderHistoryCursor.objects.filter(
        token=cursor, customer=customer
    ).first()
    if entry is None:
        raise OrderNotFound()
    return entry.created_at, entry.order_id


def _order_history_response(customer, cursor):
    orders = Order.objects.filter(customer=customer)
    if cursor is not None:
        created_at, order_id = _decode_order_history_cursor(customer, cursor)
        orders = orders.filter(
            Q(created_at__lt=created_at)
            | Q(created_at=created_at, pk__lt=order_id)
        )
    page = list(
        orders.order_by("-created_at", "-pk")[: ORDER_HISTORY_PAGE_SIZE + 1]
    )
    has_next = len(page) > ORDER_HISTORY_PAGE_SIZE
    page = page[:ORDER_HISTORY_PAGE_SIZE]
    if not page:
        return Response(
            {
                "view": "order_history",
                "message": "سفارش‌های من\nشما هنوز سفارشی ثبت نکرده‌اید.",
            }
        )
    lines = ["سفارش‌های من"]
    buttons = []
    from revisions.models import OPEN_REVISION_STATUSES, Revision

    for order in page:
        entry = (
            f"عنوان: {order.title}\nکد سفارش: {order.reference}\n"
            f"وضعیت: {STATE_LABELS.get(order.state, order.state)}"
        )
        if order.due_at is not None:
            entry += f"\nمهلت تحویل: {format_tehran_datetime(order.due_at)}"
        if order.state == "declined":
            from outbox.refunds import refund_progress

            progress = refund_progress(order.reference)
            if progress["complete"]:
                entry += (
                    f"\nبازپرداخت: تکمیل‌شده ({progress['total']} استار)"
                )
            elif progress["total"]:
                entry += (
                    "\nبازپرداخت: در انتظار "
                    f"(باقیمانده {progress['remaining']} استار)"
                )
            else:
                entry += "\nبازپرداخت: در انتظار"
        open_revision = (
            Revision.objects.filter(
                order=order, status__in=OPEN_REVISION_STATUSES
            )
            .order_by("-id")
            .first()
        )
        if open_revision is not None:
            revision_labels = {
                "awaiting_fee": "در انتظار پرداخت هزینه",
                "awaiting_confirmation": "در انتظار تأیید مدیر",
                "confirmed": "در حال انجام",
            }
            entry += (
                "\nاصلاحیه: "
                f"{revision_labels.get(open_revision.status, open_revision.status)}"
                f"\nکد اصلاحیه: {open_revision.reference}"
            )
            if open_revision.request_text:
                entry += (
                    "\nدرخواست: "
                    f"{revisions.revision_text_preview(open_revision.request_text)}"
                )
            elif open_revision.document_reference:
                entry += "\nدرخواست: فایل Word"
            if open_revision.status == "confirmed":
                deadline = open_revision.due_at or order.revision_due_at
                if deadline is not None:
                    entry += (
                        "\nمهلت اصلاحیه: "
                        f"{format_tehran_datetime(deadline)}"
                    )
        delivered_revision = (
            Revision.objects.filter(order=order, status="delivered")
            .order_by("-id")
            .first()
        )
        if delivered_revision is not None:
            delivered_send = (
                DeliverySend.objects.filter(
                    order=order,
                    file_reference__revision=delivered_revision,
                )
                .order_by("-id")
                .first()
            )
            if delivered_send is not None:
                entry += f"\nنسخه تحویل‌شده: {delivered_send.version}"
        lines.append(entry)
        buttons.append(
            {
                "text": "مشاهده سفارش",
                "action": f"order:{order.reference}",
            }
        )
        if open_revision is not None and open_revision.request_text:
            buttons.append(
                {
                    "text": "مشاهده متن کامل درخواست",
                    "action": f"revision:view:{open_revision.reference}",
                }
            )
        if open_revision is not None and open_revision.status in {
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
        if open_revision is not None and open_revision.status == "awaiting_fee":
            buttons.append(
                {
                    "text": "پرداخت هزینه اصلاحیه",
                    "action": f"pay:revision_fee:{open_revision.reference}",
                }
            )
        elif (
            order.state == "delivered"
            and open_revision is None
            and deliveries.first_confirmed_original_delivery(order) is not None
        ):
            buttons.append(
                {
                    "text": "درخواست اصلاحیه",
                    "action": f"revision:start:{order.reference}",
                }
            )
    if has_next:
        buttons.append(
            {
                "text": "صفحه بعدی",
                "action": (
                    "view:order_history:"
                    f"{_encode_order_history_cursor(customer, page[-1])}"
                ),
            }
        )
    return Response(
        {
            "view": "order_history",
            "message": "\n\n".join(lines),
            "buttons": buttons,
        }
    )


def _menu_response():
    return Response(
        {
            "view": "menu",
            "message": "منوی اصلی",
            "buttons": MENU_BUTTONS,
        }
    )


def view_response(destination, customer, cursor=None):
    clear_conversation_prompts(customer)
    if destination == "order_history":
        return _order_history_response(customer, cursor)
    if destination == "prices":
        return Response(prices_view())
    if destination == "wallet":
        return Response(wallet_view(customer))
    if destination == "terms":
        configuration = Configuration.objects.filter(pk=1).first()
        terms = configuration.terms if configuration else ""
        return Response(
            {"view": "terms", "message": f"شرایط استفاده:\n{terms}"}
        )
    if destination == "support":
        configuration = Configuration.objects.filter(pk=1).first()
        telegram = configuration.support_telegram if configuration else ""
        email = configuration.support_email if configuration else ""
        return Response(
            {
                "view": "support",
                "message": f"پشتیبانی تلگرام: {telegram}\nایمیل پشتیبانی: {email}",
            }
        )
    if destination == "shop":
        offerings = Offering.objects.order_by("position", "id")
        return Response(
            {
                "view": "shop",
                "message": "فروشگاه\nخدمت مورد نظر خود را انتخاب کنید",
                "buttons": [
                    {
                        "text": offering.title,
                        "action": f"intake:start:{offering.key}",
                    }
                    for offering in offerings
                ],
            }
        )
    return Response({"view": destination, "message": VIEW_MESSAGES[destination]})


class OrderNotFound(APIException):
    status_code = 404

    def __init__(self):
        super().__init__(
            {"reason": "order_not_found", "action": "return_to_main_menu"}
        )


class IncompleteIntake(APIException):
    status_code = 409

    def __init__(self):
        super().__init__(
            {"reason": "intake_incomplete", "action": "open_order_detail"}
        )


class PriceOfferUnavailable(APIException):
    status_code = 409

    def __init__(self):
        super().__init__(
            {
                "reason": "price_offer_unavailable",
                "action": "return_to_main_menu",
            }
        )


class InvalidSelection(APIException):
    status_code = 400

    def __init__(self):
        super().__init__(
            {
                "reason": "invalid_selection",
                "action": "return_to_main_menu",
            }
        )


class InvalidIntakeAction(Exception):
    pass


def _order_version_body(order):
    return {
        "reference": order.reference,
        "title": order.title,
        "version": order.version,
    }


def _title_edit_response(operation):
    try:
        result = operation()
    except TitleEditNotFound:
        raise OrderNotFound()
    except TitleEditInvalid:
        raise InvalidTitleEdit()
    except TitleEditLocked as exc:
        return Response(
            {
                "reason": "title_locked",
                "action": "open_order_detail",
                "order": _order_version_body(exc.order),
            },
            status=409,
        )
    except TitleEditConflict as exc:
        return Response(
            {
                "reason": "order_version_conflict",
                "action": "open_order_detail",
                "order": _order_version_body(exc.order),
            },
            status=409,
        )
    except TitleEditRetryConflict:
        raise RetryKeyConflict()
    return Response(result)


class InvalidTitleEdit(APIException):
    status_code = 400

    def __init__(self, reason="invalid_title_edit"):
        super().__init__(
            {"reason": reason, "action": "open_order_detail"}
        )


class InvalidUpdateId(APIException):
    status_code = 400

    def __init__(self):
        super().__init__(
            {
                "reason": "invalid_update_id",
                "action": "provide_numeric_update_id",
            }
        )


class InvalidRetryKey(APIException):
    status_code = 400

    def __init__(self, reason="missing_retry_key"):
        super().__init__(
            {
                "reason": reason,
                "action": "provide_retry_key",
            }
        )


class RetryKeyConflict(APIException):
    status_code = 409

    def __init__(self):
        super().__init__(
            {
                "reason": "retry_key_conflict",
                "action": "use_new_retry_key",
            }
        )


def _extract_retry_key(request):
    raw = request.headers.get("Idempotency-Key")
    if raw is None:
        raw = request.headers.get("X-Retry-Key")
    if raw is None:
        raw = request.data.get("retry_key")
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw or len(raw) > 255:
        raise InvalidRetryKey("invalid_retry_key")
    return raw


def _parse_update_id(request):
    raw = request.data.get("update_id")
    if raw is None:
        raw = request.headers.get("X-Telegram-Update-Id")
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise InvalidUpdateId()
    if isinstance(raw, int):
        if raw < 0:
            raise InvalidUpdateId()
        return raw
    if isinstance(raw, str) and raw.isascii() and raw.isdigit():
        return int(raw)
    raise InvalidUpdateId()


class DraftNotFound(APIException):
    status_code = 404

    def __init__(self):
        super().__init__(
            {"reason": "draft_not_found", "action": "return_to_main_menu"}
        )


def _require_retry_key(data):
    retry_key = data.get("retry_key")
    if not isinstance(retry_key, str) or not retry_key or len(retry_key) > 255:
        raise InvalidRetryKey()
    return retry_key


DOCUMENT_ERROR_MESSAGES = {
    "document_too_large": "حجم فایل بیشتر از ۲۰ مگابایت است. لطفاً فایل کوچک‌تری بفرستید.",
    "invalid_document": "فایل معتبر نیست. لطفاً سند دیگری بفرستید.",
    "document_unavailable": "دریافت فایل ممکن نشد. لطفاً فایل را دوباره بفرستید.",
}


def _intake_state_error(state, reason):
    conflict = reason in {"intake_version_conflict", "intake_step_mismatch"}
    body = {**state, "reason": reason, "action": "resume_intake"}
    if reason in DOCUMENT_ERROR_MESSAGES:
        body["message"] = (
            f"{DOCUMENT_ERROR_MESSAGES[reason]}\n{state['message']}"
        )
    return Response(
        body,
        status=409 if conflict else 400,
    )


def _intake_response(operation):
    try:
        result = operation()
        if result is None:
            return None
        reason = result.get("reason")
        if reason == "discount_code_rejected":
            return Response(result, status=400)
        if reason in {"discount_redemption_uncertain", "discount_redemption_unavailable"}:
            return Response(result, status=409)
        return Response(result)
    except InvalidOffering:
        return Response(
            {"reason": "invalid_offering", "action": "view_shop"},
            status=400,
        )
    except InvalidIntakeAction:
        return Response(
            {"reason": "invalid_intake_action", "action": "view_shop"},
            status=400,
        )
    except IntakeNotFound:
        raise DraftNotFound()
    except IntakeInProgress as exc:
        return Response(
            {
                **exc.state,
                "reason": "intake_in_progress",
                "action": "resume_active_intake",
            },
            status=409,
        )
    except InvalidAnswer as exc:
        return _intake_state_error(exc.state, exc.reason)
    except IntakeStale as exc:
        return _intake_state_error(exc.state, "intake_version_conflict")
    except IntakeStepMismatch as exc:
        return _intake_state_error(exc.state, "intake_step_mismatch")
    except IntakeRetryConflict:
        raise RetryKeyConflict()


def _intake_action(customer, referenced, data):
    matched = False

    def operation():
        nonlocal matched
        if referenced.startswith("start:"):
            matched = True
            offering_key = referenced.partition(":")[2]
            retry_key = _require_retry_key(data)
            return start_intake(customer, offering_key, retry_key=retry_key)
        if referenced.startswith("resume:"):
            matched = True
            reference = referenced.partition(":")[2]
            return resume_intake(customer, reference)
        if referenced.startswith("answer:"):
            matched = True
            parts = referenced.split(":")
            if len(parts) < 4:
                raise InvalidIntakeAction()
            reference, step, version_text = parts[1], parts[2], parts[3]
            if not version_text.isascii() or not version_text.isdigit():
                raise InvalidIntakeAction()
            version = int(version_text)
            if version < 1:
                raise InvalidIntakeAction()
            inline_value = ":".join(parts[4:]) if len(parts) > 4 else None
            if "answer" in data:
                answer = data.get("answer")
            else:
                answer = inline_value
            file_reference = data.get("file_reference") or data.get(
                "document_reference"
            )
            retry_key = _require_retry_key(data)
            return answer_intake(
                customer,
                reference,
                step,
                version,
                answer,
                retry_key=retry_key,
                file_reference=file_reference,
            )
        if referenced.startswith("discard:"):
            matched = True
            parts = referenced.split(":")
            if len(parts) != 3:
                raise InvalidIntakeAction()
            reference, version_text = parts[1], parts[2]
            if not version_text.isascii() or not version_text.isdigit():
                raise InvalidIntakeAction()
            version = int(version_text)
            if version < 1:
                raise InvalidIntakeAction()
            retry_key = _require_retry_key(data)
            return discard_intake(
                customer, reference, version, retry_key=retry_key
            )
        return None

    response = _intake_response(operation)
    if response is None and not matched:
        raise OrderNotFound()
    return response


def _top_up_response(operation):
    try:
        return Response(operation())
    except payments.InvalidTopUpAmount:
        return Response(
            {
                "reason": "invalid_top_up_amount",
                "action": "view:wallet",
                "message": "مبلغ شارژ کیف پول باید یک عدد صحیح مثبت باشد.",
            },
            status=400,
        )
    except payments.ActiveAttemptExists as exc:
        return Response(
            {
                "reason": "active_attempt_exists",
                "action": "resume_active_attempt",
                "active_attempt": payments.attempt_summary(exc.attempt),
            },
            status=409,
        )


def _revision_response(operation):
    from orders.documents import DocumentError

    try:
        return Response(operation())
    except revisions.RevisionNotFound:
        raise OrderNotFound()
    except revisions.RevisionRetryConflict:
        raise RetryKeyConflict()
    except revisions.RevisionIneligible:
        return Response(
            {
                "reason": "revision_ineligible",
                "action": "open_order_detail",
                "message": "امکان ثبت اصلاحیه برای این سفارش وجود ندارد.",
            },
            status=409,
        )
    except revisions.RevisionAlreadyOpen:
        return Response(
            {
                "reason": "revision_already_open",
                "action": "open_order_detail",
                "message": "برای این سفارش یک اصلاحیه باز وجود دارد.",
            },
            status=409,
        )
    except revisions.RevisionVersionConflict as exc:
        return Response(
            {
                "reason": "revision_version_conflict",
                "action": "open_order_detail",
                "order": {"reference": exc.order.reference},
                "revision": revisions.revision_latest_view(exc.revision, exc.order),
                "message": "درخواست اصلاحیه به‌روز شده است. لطفاً نسخه جدید را باز کنید.",
            },
            status=409,
        )
    except revisions.RevisionLocked as exc:
        return Response(
            {
                "reason": "revision_locked",
                "action": "open_order_detail",
                "order": {"reference": exc.order.reference},
                "revision": revisions.revision_latest_view(exc.revision, exc.order),
                "message": "این اصلاحیه تأیید یا تحویل شده و قابل ویرایش نیست.",
            },
            status=409,
        )
    except revisions.RevisionInvalid as exc:
        reason = exc.reason
        messages = {
            "invalid_revision_content": "متن اصلاحیه نمی‌تواند خالی باشد.",
            "invalid_offering": "امکان ثبت اصلاحیه برای این خدمت وجود ندارد.",
            "invalid_document": DOCUMENT_ERROR_MESSAGES["invalid_document"],
        }
        return Response(
            {
                "reason": reason,
                "action": "open_order_detail",
                "message": messages.get(
                    reason, "درخواست اصلاحیه معتبر نیست."
                ),
            },
            status=400,
        )
    except DocumentError as exc:
        reason = str(exc)
        return Response(
            {
                "reason": reason,
                "action": "open_order_detail",
                "message": DOCUMENT_ERROR_MESSAGES.get(
                    reason, "فایل اصلاحیه معتبر نیست."
                ),
            },
            status=400,
        )


def _revision_content_from(data):
    text = data.get("revision_text")
    if text is None:
        text = data.get("content")
    if text is None:
        text = data.get("request_text")
    return {
        "text": text if isinstance(text, str) else "",
        "file_reference": data.get("file_reference")
        or data.get("document_reference"),
        "telegram_document": data.get("telegram_document"),
    }


def _revision_callback(customer, action, referenced, data):
    revision_reference = None
    if action == "request_revision":
        mode = "start"
        order_reference = referenced
    else:
        mode, separator, remainder = referenced.partition(":")
        if not separator:
            mode = "start"
            order_reference = referenced
        elif mode == "amend":
            version_prefix, version_separator, version_text = (
                remainder.rpartition(":")
            )
            if (
                not version_separator
                or not version_text.isascii()
                or not version_text.isdigit()
                or int(version_text) < 1
            ):
                raise OrderNotFound()
            expected_version = int(version_text)
            order_reference, revision_separator, revision_reference = (
                version_prefix.rpartition(":")
            )
            if not revision_separator:
                order_reference = version_prefix
                revision_reference = None
            elif not order_reference or not revision_reference:
                raise OrderNotFound()
        elif mode in {
            "start",
            "request",
            "new",
            "open",
            "begin",
            "submit",
        }:
            order_reference = remainder
        elif mode == "view":
            pass
        else:
            mode = "start"
            order_reference = referenced
    if mode == "view":
        if not remainder:
            raise OrderNotFound()
        return _revision_response(
            lambda: revisions.revision_content_view(customer, remainder)
        )
    if mode == "amend":
        content = _revision_content_from(data)
        retry_key = _require_retry_key(data)
        if any(
            key in data
            for key in (
                "revision_text",
                "content",
                "request_text",
                "telegram_document",
                "file_reference",
                "document_reference",
            )
        ):
            return _revision_response(
                lambda: revisions.amend_revision(
                    customer,
                    order_reference,
                    expected_version,
                    revision_reference=revision_reference,
                    text=content["text"],
                    file_reference=content["file_reference"],
                    telegram_document=content["telegram_document"],
                    retry_key=retry_key,
                )
            )
        return _revision_response(
            lambda: revisions.begin_revision_prompt(
                customer,
                order_reference,
                expected_version,
                revision_reference=revision_reference,
            )
        )
    if mode == "submit" or any(
        key in data
        for key in (
            "revision_text",
            "content",
            "request_text",
            "telegram_document",
            "file_reference",
            "document_reference",
        )
    ):
        content = _revision_content_from(data)
        retry_key = _require_retry_key(data)
        return _revision_response(
            lambda: revisions.submit_revision(
                customer,
                order_reference,
                text=content["text"],
                file_reference=content["file_reference"],
                telegram_document=content["telegram_document"],
                retry_key=retry_key,
            )
        )
    return _revision_response(
        lambda: revisions.begin_revision_prompt(customer, order_reference)
    )


def _dispatch_update(data, sender_id, customer):
    require_private_chat(data.get("chat_type"))
    kind = data.get("kind")
    if kind == "successful_payment":
        result = payments.handle_successful_payment(customer, dict(data))
        if result is not None:
            return Response(result)
        return Response({"message": "درخواست شما دریافت شد."})
    if kind == "refund_request":
        payments.record_event(customer, kind, dict(data))
        return Response({"message": "درخواست شما دریافت شد."})
    if kind == "pre_checkout_query":
        started = time.monotonic()
        result = payments.handle_precheckout(customer, dict(data))
        from openscience.monitoring import record_checkout_latency

        try:
            record_checkout_latency((time.monotonic() - started) * 1000.0)
        except Exception:
            pass
        return Response(result)
    if kind == "pre_checkout_outcome":
        return Response(payments.record_precheckout_outcome(customer, dict(data)))
    require_channel_membership(sender_id)
    if kind == "callback":
        text = data.get("text", "")
        if text == "return_to_main_menu":
            clear_conversation_prompts(customer)
            return _menu_response()
        action, separator, referenced = text.partition(":")
        if separator:
            if action == "intake":
                return _intake_action(customer, referenced, data)
            if action == "wallet":
                if referenced == "redeem":
                    return Response(begin_wallet_redemption(customer))
                if referenced == "top_up":
                    return Response(payments.begin_wallet_top_up(customer))
                if referenced.startswith("top_up:"):
                    amount_text = referenced.partition(":")[2]
                    return _top_up_response(
                        lambda: payments.start_top_up(customer, amount_text)
                    )
                raise OrderNotFound()
            if action in {"revision", "request_revision", "revision_request"}:
                return _revision_callback(customer, action, referenced, data)
            if action == "view":
                clear_conversation_prompts(customer)
                if referenced == "invitations":
                    return Response(referrals.personal_invitations(customer))
                if referenced == "statistics":
                    return Response(referrals.statistics(customer))
                if referenced == "order_history" or referenced.startswith(
                    "order_history:"
                ):
                    cursor = None
                    if referenced.startswith("order_history:"):
                        cursor = referenced.partition(":")[2]
                    return view_response("order_history", customer, cursor)
                if referenced.startswith("price_offer:"):
                    reference = referenced.partition(":")[2]
                    try:
                        return Response(
                            quotes.price_offer_view(customer, reference)
                        )
                    except quotes.PriceOfferNotFound:
                        raise OrderNotFound()
                if referenced in VIEW_MESSAGES or referenced in {"terms", "support"}:
                    return view_response(referenced, customer)
                raise OrderNotFound()
            if action == "file":
                if (
                    not referenced.isascii()
                    or not referenced.isdigit()
                    or int(referenced) < 1
                ):
                    raise OrderNotFound()
                try:
                    result = deliveries.retrieve_order_archive_by_id(
                        customer, int(referenced)
                    )
                except deliveries.OrderFileNotFound:
                    raise OrderNotFound()
                except deliveries.DeliveryWaitingForMembership:
                    raise ChannelMembershipRequired(
                        settings.PUBLIC_CHANNEL_JOIN_URL
                    )
                except deliveries.DeliveryMembershipUnavailable:
                    raise MembershipCheckUnavailable()
                except deliveries.OrderFileUnavailable as exc:
                    reason = (
                        "document_unavailable"
                        if exc.reason
                        in {
                            "release_archive_unavailable",
                            "document_unavailable",
                            "document_deleted",
                        }
                        else "delivery_unavailable"
                    )
                    message = (
                        "دریافت فایل ممکن نشد. لطفاً دوباره تلاش کنید."
                        if reason == "document_unavailable"
                        else "امکان ارسال فایل این سفارش وجود ندارد."
                    )
                    return Response(
                        {
                            "reason": reason,
                            "action": "open_order_detail",
                            "message": message,
                        },
                        status=409,
                    )
                except deliveries.OrderFileSendPending:
                    return Response(
                        {
                            "reason": "temporary_failure",
                            "action": "retry_with_same_request",
                        },
                        status=503,
                    )
                if result["status"] == "ignored":
                    return Response({"message": "درخواست شما دریافت شد."})
                if result["status"] == "pending":
                    return Response(
                        {"message": "فایل سفارش در حال ارسال است."}
                    )
                if result["status"] == "already_delivered":
                    return Response(
                        {"message": "این فایل قبلاً برای شما ارسال شده است."}
                    )
                return Response(
                    {"message": "فایل سفارش در چت خصوصی ارسال شد."}
                )
            if action == "order":
                detail = order_detail(customer, referenced)
                if detail is None:
                    raise OrderNotFound()
                clear_conversation_prompts(customer)
                return Response(detail)
            if action == "price_offer":
                try:
                    return Response(
                        quotes.present_price_offer(customer, referenced)
                    )
                except quotes.IntakeIncomplete:
                    raise IncompleteIntake()
                except (quotes.RateUnavailable, quotes.SelectionUnavailable):
                    raise PriceOfferUnavailable()
                except quotes.PriceOfferNotFound:
                    raise OrderNotFound()
            if action == "pay":
                purpose, purpose_separator, order_reference = (
                    referenced.partition(":")
                )
                if not purpose_separator:
                    raise OrderNotFound()
                if purpose == "cancel":
                    try:
                        attempt = payments.cancel_attempt(
                            customer, order_reference
                        )
                    except payments.AttemptNotFound:
                        return Response(
                            {
                                "reason": "payment_not_found",
                                "action": "return_to_main_menu",
                            },
                            status=404,
                        )
                    except payments.AttemptAlreadyApproved:
                        return Response(
                            {
                                "reason": "attempt_already_approved",
                                "action": "return_to_main_menu",
                            },
                            status=409,
                        )
                    return Response(
                        {
                            "view": "checkout_cancelled",
                            "message": "پرداخت لغو شد.",
                            "attempt": payments.attempt_summary(attempt),
                        }
                    )
                if purpose == "top_up":
                    return _top_up_response(
                        lambda: payments.start_top_up(
                            customer, order_reference
                        )
                    )
                if purpose == "revision_fee":
                    revision_reference, amount_separator, amount_text = (
                        order_reference.partition(":")
                    )
                    requested_amount = None
                    if amount_separator:
                        if (
                            not amount_text.isascii()
                            or not amount_text.isdigit()
                        ):
                            return Response(
                                {
                                    "reason": "amount_mismatch",
                                    "action": "return_to_main_menu",
                                },
                                status=400,
                            )
                        requested_amount = int(amount_text)
                    if "amount" in data:
                        body_amount = data.get("amount")
                        if (
                            isinstance(body_amount, bool)
                            or not isinstance(body_amount, int)
                            or (
                                requested_amount is not None
                                and body_amount != requested_amount
                            )
                        ):
                            return Response(
                                {
                                    "reason": "amount_mismatch",
                                    "action": "return_to_main_menu",
                                },
                                status=400,
                            )
                        requested_amount = body_amount
                    try:
                        return Response(
                            payments.start_revision_fee(
                                customer,
                                revision_reference,
                                amount=requested_amount,
                            )
                        )
                    except payments.RevisionNotFound:
                        return Response(
                            {
                                "reason": "revision_not_found",
                                "action": "return_to_main_menu",
                            },
                            status=404,
                        )
                    except payments.RevisionFeeNotRequired:
                        return Response(
                            {
                                "reason": "revision_fee_not_required",
                                "action": "return_to_main_menu",
                            },
                            status=409,
                        )
                    except payments.RevisionFeeAlreadyPaid:
                        return Response(
                            {
                                "reason": "revision_fee_already_paid",
                                "action": "return_to_main_menu",
                            },
                            status=409,
                        )
                    except payments.RevisionAmountMismatch:
                        return Response(
                            {
                                "reason": "amount_mismatch",
                                "action": "return_to_main_menu",
                            },
                            status=400,
                        )
                    except payments.ActiveAttemptExists as exc:
                        summary = payments.attempt_summary(exc.attempt)
                        return Response(
                            {
                                "reason": "active_attempt_exists",
                                "action": "resume_active_attempt",
                                "active_attempt": summary,
                            },
                            status=409,
                        )
                if purpose in {"deposit", "final_payment"}:
                    start = (
                        payments.start_deposit
                        if purpose == "deposit"
                        else payments.start_final_payment
                    )
                    try:
                        return Response(start(customer, order_reference))
                    except payments.QuoteMissing:
                        return Response(
                            {
                                "reason": "quote_missing",
                                "action": "open_order_detail",
                            },
                            status=409,
                        )
                    except payments.ObligationAlreadyPaid:
                        return Response(
                            {
                                "reason": "obligation_already_paid",
                                "action": "open_order_detail",
                            },
                            status=409,
                        )
                    except payments.FinalPaymentNotReady:
                        return Response(
                            {
                                "reason": "checkout_unavailable",
                                "action": "open_order_detail",
                            },
                            status=409,
                        )
                    except payments.ReleaseTargetMissing:
                        return Response(
                            {
                                "reason": "checkout_unavailable",
                                "action": "open_order_detail",
                            },
                            status=409,
                        )
                    except payments.ActiveAttemptExists as exc:
                        summary = payments.attempt_summary(exc.attempt)
                        return Response(
                            {
                                "reason": "active_attempt_exists",
                                "action": "resume_active_attempt",
                                "active_attempt": summary,
                            },
                            status=409,
                        )
                    except payments.CheckoutUnavailable:
                        raise OrderNotFound()
                if not Order.objects.filter(
                    customer=customer, reference=order_reference
                ).exists():
                    raise OrderNotFound()
                return Response(
                    {
                        "reason": "checkout_unavailable",
                        "action": "open_order_detail",
                    },
                    status=409,
                )
            if action == "select":
                reference, choice_separator, choice = referenced.partition(":")
                if not choice_separator:
                    raise InvalidSelection()
                try:
                    return Response(
                        quotes.select_price_offer(
                            customer,
                            reference,
                            choice,
                            order_reference=data.get("order_reference"),
                            price_offer_reference=data.get(
                                "price_offer_reference"
                            ),
                            retry_key=data.get("retry_key"),
                        )
                    )
                except quotes.InvalidSelection:
                    raise InvalidSelection()
                except quotes.RetryKeyConflict:
                    raise RetryKeyConflict()
                except quotes.SelectionUnavailable:
                    raise PriceOfferUnavailable()
                except quotes.RateUnavailable:
                    raise PriceOfferUnavailable()
                except quotes.PriceOfferNotFound:
                    raise OrderNotFound()
            if action == "edit_title":
                reference, version_separator, version_text = (
                    referenced.partition(":")
                )
                if not Order.objects.filter(
                    customer=customer, reference=reference
                ).exists():
                    raise OrderNotFound()
                if not version_separator:
                    if "title" in data:
                        raise InvalidTitleEdit("invalid_order_version")
                    return Response(
                        {"message": "درخواست شما دریافت شد."}
                    )
                if (
                    not version_text.isascii()
                    or not version_text.isdigit()
                    or int(version_text) < 1
                ):
                    raise InvalidTitleEdit("invalid_order_version")
                if "title" not in data:
                    return _title_edit_response(
                        lambda: begin_title_edit_prompt(
                            customer, reference, int(version_text)
                        )
                    )
                title = data.get("title")
                if (
                    not isinstance(title, str)
                    or not title.strip()
                    or len(title) > 255
                ):
                    raise InvalidTitleEdit()
                retry_key = data.get("retry_key")
                if not isinstance(retry_key, str) or not retry_key:
                    raise InvalidRetryKey()
                return _title_edit_response(
                    lambda: edit_order_title(
                        customer,
                        reference,
                        int(version_text),
                        title,
                        retry_key=retry_key,
                    )
                )
            if not Order.objects.filter(
                customer=customer, reference=referenced
            ).exists():
                raise OrderNotFound()
            return Response({"message": "درخواست شما دریافت شد."})
        order = Order.objects.filter(
            customer=customer, reference=text
        ).first()
        if order is not None:
            return Response(
                {
                    "order": {
                        "reference": order.reference,
                        "title": order.title,
                        "researcher_name": order.researcher_name,
                    }
                }
            )
        if text and not any(separator in text for separator in "_: "):
            raise OrderNotFound()
    if kind == "message":
        text = data.get("text", "")
        telegram_document = data.get("telegram_document")
        candidate_retry_key = data.get("retry_key")
        retries = (
            MutationRetry.objects.filter(
                customer=customer, retry_key=candidate_retry_key
            )
            if isinstance(candidate_retry_key, str)
            else MutationRetry.objects.none()
        )
        has_intake_replay = retries.filter(action="intake_answer").exists()
        file_reference = data.get("file_reference") or data.get("document_reference")
        if (
            telegram_document is None
            and not file_reference
            and not has_intake_replay
            and not text.startswith("/")
            and payments.has_wallet_top_up_prompt(customer)
        ):
            def top_up_operation():
                result = payments.start_top_up(customer, text)
                payments.clear_wallet_top_up_prompt(customer)
                return result

            return _top_up_response(top_up_operation)
        if (
            telegram_document is None
            and not file_reference
            and not has_intake_replay
            and (
                (
                    text
                    and not text.startswith("/")
                    and has_wallet_redemption_prompt(customer)
                )
                or retries.filter(action="wallet_redeem").exists()
            )
        ):
            retry_key = _require_retry_key(data)
            try:
                result, status = redeem_wallet_code(
                    customer, text, retry_key=retry_key
                )
            except WalletRetryConflict:
                raise RetryKeyConflict()
            return Response(result, status=status)
        if telegram_document is None and (
            text == "/start" or text.startswith("/start ")
        ):
            token = text[len("/start "):].strip() if text.startswith("/start ") else ""
            if token:
                referrals.attribute_invitation(token, customer)
            clear_conversation_prompts(customer)
            return _menu_response()
        if telegram_document is None and text in COMMAND_VIEWS:
            return view_response(COMMAND_VIEWS[text], customer)
        if (
            telegram_document is None
            and not file_reference
            and not has_intake_replay
            and not text.startswith("/")
            and text
            and (
                TitleEditPrompt.objects.filter(customer=customer).exists()
                or retries.filter(action="edit_title").exists()
            )
        ):
            retry_key = _require_retry_key(data)

            def title_prompt_operation():
                result = submit_title_edit_prompt(
                    customer, text, retry_key=retry_key
                )
                if result is None:
                    raise TitleEditNotFound()
                return result

            return _title_edit_response(title_prompt_operation)
        if (
            (
                revisions.has_prompt(customer)
                or retries.filter(action="revision_submit").exists()
                or retries.filter(action="revision_amend").exists()
            )
            and (
                telegram_document is not None
                or file_reference
                or not text.startswith("/")
            )
        ):
            retry_key = _require_retry_key(data)
            response = _revision_response(
                lambda: revisions.submit_revision_prompt(
                    customer,
                    text,
                    retry_key=retry_key,
                    file_reference=file_reference,
                    telegram_document=telegram_document,
                )
            )
            if response is not None:
                return response
        has_active_intake = IntakeDraft.objects.filter(
            customer=customer, status="active"
        ).exists()
        if (
            (
                telegram_document is not None
                or (not text.startswith("/") and (text or file_reference))
            )
            and (has_active_intake or has_intake_replay)
        ):
            retry_key = _require_retry_key(data)
            response = _intake_response(
                lambda: answer_active_intake(
                    customer,
                    text,
                    retry_key=retry_key,
                    file_reference=file_reference,
                    telegram_document=telegram_document,
                )
            )
            if response is not None:
                return response
    return Response({"message": "درخواست شما دریافت شد."})


class PollerHeartbeatView(APIView):
    authentication_classes = [BotCredentialsAuthentication]

    def post(self, request):
        from openscience.monitoring import record_heartbeat

        update_count = request.data.get("update_count", 0)
        if (
            isinstance(update_count, bool)
            or not isinstance(update_count, int)
            or update_count < 0
        ):
            update_count = 0
        record_heartbeat(
            "poller",
            detail={
                "empty_poll": update_count == 0,
                "update_count": update_count,
            },
        )
        return Response({"ok": True})


class UpdateView(APIView):
    authentication_classes = [BotCredentialsAuthentication]

    def post(self, request):
        if not isinstance(request.data, Mapping):
            raise ParseError("request body must be a JSON object")
        sender_id = parse_telegram_sender_id(
            request.headers.get("X-Telegram-Sender-Id")
        )
        display_name = request.data.get("display_name", "")
        update_id = _parse_update_id(request)
        retry_key = _extract_retry_key(request)
        customer = resolve_customer(sender_id, display_name)
        data = request.data
        if retry_key is not None:
            data = dict(request.data)
            data["retry_key"] = retry_key
        if update_id is None:
            return _dispatch_update(data, sender_id, customer)
        payload = json.loads(json.dumps(dict(data)))
        try:
            return receive_and_process(
                update_id, sender_id, customer, payload, _dispatch_update
            )
        except APIException:
            raise
        except Exception:
            return Response(
                {
                    "reason": "temporary_failure",
                    "action": "retry_with_same_request",
                },
                status=503,
                headers={"X-Telegram-Update-Status": "failed"},
            )
