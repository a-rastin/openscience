from rest_framework.response import Response
from rest_framework.views import APIView

from access.authentication import BotCredentialsAuthentication
from access.chat import require_private_chat
from access.customers import parse_telegram_sender_id, resolve_customer
from access.membership import require_channel_membership
from orders.models import Order


class UpdateView(APIView):
    authentication_classes = [BotCredentialsAuthentication]

    def post(self, request):
        sender_id = parse_telegram_sender_id(
            request.headers.get("X-Telegram-Sender-Id")
        )
        customer = resolve_customer(sender_id, request.data.get("display_name", ""))
        kind = request.data.get("kind")
        if kind not in {"successful_payment", "refund_request"}:
            require_channel_membership(sender_id)
            require_private_chat(request.data.get("chat_type"))
            if kind == "callback":
                order = Order.objects.filter(
                    customer=customer, reference=request.data.get("text", "")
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
        return Response({"message": "درخواست شما دریافت شد."})
