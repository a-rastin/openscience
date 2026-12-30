import http.client
import json
import urllib.error
import urllib.request

from django.conf import settings


class TelegramError(Exception):
    def __init__(
        self,
        message,
        *,
        status_code=None,
        retry_after=None,
        ambiguous=False,
        reason="telegram_failure",
    ):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after = retry_after
        self.ambiguous = ambiguous
        self.reason = reason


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
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            retry_after = None
            try:
                body = json.loads(error.read())
                value = (body.get("parameters") or {}).get("retry_after")
                if (
                    isinstance(value, int)
                    and not isinstance(value, bool)
                    and value > 0
                ):
                    retry_after = value
            except (ValueError, AttributeError, OSError):
                pass
            if error.code == 429:
                reason = "telegram_retry_after"
            elif error.code >= 500:
                reason = "telegram_server_error"
            else:
                reason = "telegram_rejected"
            raise TelegramError(
                "telegram request failed",
                status_code=error.code,
                retry_after=retry_after,
                reason=reason,
            ) from error
        except (
            urllib.error.URLError,
            TimeoutError,
            OSError,
            http.client.HTTPException,
        ) as error:
            raise TelegramError(
                "telegram request uncertain",
                ambiguous=True,
                reason="telegram_outcome_uncertain",
            ) from error
