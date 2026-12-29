from rest_framework.exceptions import APIException
from rest_framework.response import Response
from rest_framework.views import APIView

from access.authentication import BotCredentialsAuthentication
from access.chat import require_private_chat
from access.customers import parse_telegram_sender_id, resolve_customer
from access.membership import require_channel_membership
from orders.models import FileReference, Order

MENU_BUTTONS = [
    {"text": "فروشگاه", "action": "view:shop"},
    {"text": "سفارش‌های من", "action": "view:order_history"},
    {"text": "کیف پول", "action": "view:wallet"},
    {"text": "قیمت‌ها", "action": "view:prices"},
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
}


class OrderNotFound(APIException):
    status_code = 404

    def __init__(self):
        super().__init__(
            {"reason": "order_not_found", "action": "return_to_main_menu"}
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
                        if referenced in VIEW_MESSAGES:
                            return Response(
                                {
                                    "view": referenced,
                                    "message": VIEW_MESSAGES[referenced],
                                }
                            )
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
            if text == "/start":
                return Response(
                    {
                        "view": "menu",
                        "message": "منوی اصلی",
                        "buttons": MENU_BUTTONS,
                    }
                )
            if text in COMMAND_VIEWS:
                destination = COMMAND_VIEWS[text]
                return Response(
                    {
                        "view": destination,
                        "message": VIEW_MESSAGES[destination],
                    }
                )
        return Response({"message": "درخواست شما دریافت شد."})
