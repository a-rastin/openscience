from datetime import datetime

from django.core import signing
from django.db import transaction
from django.db.models import Q
from rest_framework.exceptions import APIException
from rest_framework.response import Response
from rest_framework.views import APIView

from access.authentication import BotCredentialsAuthentication
from access.chat import require_private_chat
from access.customers import parse_telegram_sender_id, resolve_customer
from access.membership import require_channel_membership
from access.models import Configuration
from orders.models import FileReference, Order
from orders.services import order_detail, title_is_editable
from referrals import services as referrals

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
ORDER_HISTORY_CURSOR_SALT = "orders.order_history"


def _encode_order_history_cursor(customer, order):
    return signing.dumps(
        {
            "customer_id": customer.pk,
            "created_at": order.created_at.isoformat(),
            "order_id": order.pk,
        },
        salt=ORDER_HISTORY_CURSOR_SALT,
    )


def _decode_order_history_cursor(customer, cursor):
    try:
        data = signing.loads(cursor, salt=ORDER_HISTORY_CURSOR_SALT)
        if data["customer_id"] != customer.pk:
            raise OrderNotFound()
        return datetime.fromisoformat(data["created_at"]), data["order_id"]
    except OrderNotFound:
        raise
    except Exception:
        raise OrderNotFound()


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
    for order in page:
        lines.append(f"عنوان: {order.title}\nکد سفارش: {order.reference}")
    body = {"view": "order_history", "message": "\n\n".join(lines)}
    if has_next:
        body["buttons"] = [
            {
                "text": "صفحه بعدی",
                "action": (
                    "view:order_history:"
                    f"{_encode_order_history_cursor(customer, page[-1])}"
                ),
            }
        ]
    return Response(body)


def view_response(destination, customer, cursor=None):
    if destination == "order_history":
        return _order_history_response(customer, cursor)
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
    return Response({"view": destination, "message": VIEW_MESSAGES[destination]})


class OrderNotFound(APIException):
    status_code = 404

    def __init__(self):
        super().__init__(
            {"reason": "order_not_found", "action": "return_to_main_menu"}
        )


def _order_version_body(order):
    return {
        "reference": order.reference,
        "title": order.title,
        "version": order.version,
    }


class InvalidTitleEdit(APIException):
    status_code = 400

    def __init__(self, reason="invalid_title_edit"):
        super().__init__(
            {"reason": reason, "action": "open_order_detail"}
        )


class UpdateView(APIView):
    authentication_classes = [BotCredentialsAuthentication]

    def post(self, request):
        sender_id = parse_telegram_sender_id(
            request.headers.get("X-Telegram-Sender-Id")
        )
        customer = resolve_customer(sender_id, request.data.get("display_name", ""))
        require_private_chat(request.data.get("chat_type"))
        kind = request.data.get("kind")
        if kind not in {"successful_payment", "refund_request"}:
            require_channel_membership(sender_id)
            if kind == "callback":
                text = request.data.get("text", "")
                action, separator, referenced = text.partition(":")
                if separator:
                    if action == "view":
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
                        if referenced in VIEW_MESSAGES or referenced in {"terms", "support"}:
                            return view_response(referenced, customer)
                        raise OrderNotFound()
                    if action == "file":
                        order_reference, file_separator, file_reference = (
                            referenced.partition(":")
                        )
                        if not file_separator or not FileReference.objects.filter(
                            order__customer=customer,
                            order__reference=order_reference,
                            reference=file_reference,
                        ).exists():
                            raise OrderNotFound()
                        return Response({"message": "درخواست شما دریافت شد."})
                    if action == "order":
                        detail = order_detail(customer, referenced)
                        if detail is None:
                            raise OrderNotFound()
                        return Response(detail)
                    if action == "edit_title":
                        reference, version_separator, version_text = (
                            referenced.partition(":")
                        )
                        if not Order.objects.filter(
                            customer=customer, reference=reference
                        ).exists():
                            raise OrderNotFound()
                        if not version_separator:
                            return Response(
                                {"message": "درخواست شما دریافت شد."}
                            )
                        if (
                            not version_text.isascii()
                            or not version_text.isdigit()
                        ):
                            raise InvalidTitleEdit("invalid_order_version")
                        title = request.data.get("title")
                        if (
                            not isinstance(title, str)
                            or not title.strip()
                            or len(title) > 255
                        ):
                            raise InvalidTitleEdit()
                        with transaction.atomic():
                            order = (
                                Order.objects.select_for_update()
                                .filter(customer=customer, reference=reference)
                                .first()
                            )
                            if order is None:
                                raise OrderNotFound()
                            if not title_is_editable(order):
                                return Response(
                                    {
                                        "reason": "title_locked",
                                        "action": "open_order_detail",
                                        "order": _order_version_body(order),
                                    },
                                    status=409,
                                )
                            if order.version != int(version_text):
                                return Response(
                                    {
                                        "reason": "order_version_conflict",
                                        "action": "open_order_detail",
                                        "order": _order_version_body(order),
                                    },
                                    status=409,
                                )
                            order.title = title
                            order.version += 1
                            order.save(update_fields=["title", "version"])
                        return Response(order_detail(customer, reference))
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
            text = request.data.get("text", "")
            if text == "/start" or text.startswith("/start "):
                token = text[len("/start "):].strip() if text.startswith("/start ") else ""
                if token:
                    referrals.attribute_invitation(token, customer)
                return Response(
                    {
                        "view": "menu",
                        "message": "منوی اصلی",
                        "buttons": MENU_BUTTONS,
                    }
                )
            if text in COMMAND_VIEWS:
                return view_response(COMMAND_VIEWS[text], customer)
        return Response({"message": "درخواست شما دریافت شد."})
