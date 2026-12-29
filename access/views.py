from rest_framework.response import Response
from rest_framework.views import APIView

from access.authentication import BotCredentialsAuthentication
from access.customers import parse_telegram_sender_id, resolve_customer


class UpdateView(APIView):
    authentication_classes = [BotCredentialsAuthentication]

    def post(self, request):
        sender_id = parse_telegram_sender_id(
            request.headers.get("X-Telegram-Sender-Id")
        )
        resolve_customer(sender_id, request.data.get("display_name", ""))
        return Response({"message": "درخواست شما دریافت شد."})
