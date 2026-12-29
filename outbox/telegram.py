import json
import urllib.request

from django.conf import settings


class TelegramAdapter:
    def __init__(self, *, base_url=None, token=None):
        self.base_url = (base_url or settings.TELEGRAM_API_BASE_URL).rstrip("/")
        self.token = token or settings.TELEGRAM_BOT_TOKEN

    def send_message(self, chat_id, text):
        return self._post("sendMessage", {"chat_id": chat_id, "text": text})

    def send_document(self, chat_id, document):
        return self._post(
            "sendDocument", {"chat_id": chat_id, "document": document}
        )

    def refund_stars(self, user_id, telegram_payment_charge_id):
        return self._post(
            "refundStarPayment",
            {
                "user_id": user_id,
                "telegram_payment_charge_id": telegram_payment_charge_id,
            },
        )

    def _post(self, method, payload):
        request = urllib.request.Request(
            f"{self.base_url}/bot{self.token}/{method}",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.loads(response.read())
