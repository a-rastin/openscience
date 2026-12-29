import json
import urllib.request

from django.conf import settings


class TelegramAdapter:
    def __init__(self, *, base_url=None, token=None):
        self.base_url = (base_url or settings.TELEGRAM_API_BASE_URL).rstrip("/")
        self.token = token or settings.TELEGRAM_BOT_TOKEN

    def send_message(self, chat_id, text):
        request = urllib.request.Request(
            f"{self.base_url}/bot{self.token}/sendMessage",
            data=json.dumps({"chat_id": chat_id, "text": text}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.loads(response.read())
