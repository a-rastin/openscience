from rest_framework.response import Response
from rest_framework.views import APIView

from access.customers import resolve_customer


class UpdateView(APIView):
    def post(self, request):
        resolve_customer(
            int(request.headers["X-Telegram-Sender-Id"]),
            request.data.get("display_name", ""),
        )
        return Response({"message": "درخواست شما دریافت شد."})
