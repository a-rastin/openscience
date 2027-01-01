import inspect
import http.client
import json
import os
import urllib.error
import urllib.parse
import urllib.request
import uuid

from django.conf import settings


TELEGRAM_MESSAGE_LIMIT = 4096


def _star_transaction_getter_is_paginated(getter):
    try:
        parameters = inspect.signature(getter).parameters.values()
    except (TypeError, ValueError):
        return False
    return any(
        parameter.kind == parameter.VAR_KEYWORD
        or parameter.name in {"offset", "limit"}
        for parameter in parameters
    )


def fetch_star_transactions(getter, *, require_stable_pages=False):
    limit = 100
    if not _star_transaction_getter_is_paginated(getter):
        transactions = getter()
        if not isinstance(transactions, list):
            return None, False
        return transactions, len(transactions) < limit
    transactions = []
    previous = None
    seen = set()
    offset = 0
    for _ in range(1000):
        page = getter(offset=offset, limit=limit)
        if not isinstance(page, list) or len(page) > limit:
            return None, False
        if previous is not None and page and page == previous:
            return transactions, False
        if require_stable_pages:
            # Telegram reuses a charge ID for its refund in the opposite direction.
            keys = set()
            for row in page:
                if (
                    not isinstance(row, dict)
                    or not isinstance(row.get("id"), str)
                    or not row["id"]
                    or type(row.get("amount")) is not int
                    or type(row.get("date")) is not int
                ):
                    return transactions, False
                keys.add((row["id"], row["amount"] < 0))
            if keys & seen:
                return transactions, False
            seen.update(keys)
        previous = page
        transactions.extend(page)
        if len(page) < limit:
            return transactions, True
        offset += len(page)
    return transactions, False


def _telegram_error_from_response(status, raw):
    retry_after = None
    try:
        body = json.loads(raw)
        value = (body.get("parameters") or {}).get("retry_after")
        if (
            isinstance(value, int)
            and not isinstance(value, bool)
            and value > 0
        ):
            retry_after = value
    except (ValueError, AttributeError, TypeError):
        pass
    if status == 429:
        reason = "telegram_retry_after"
    elif status >= 500:
        reason = "telegram_server_error"
    else:
        reason = "telegram_rejected"
    return TelegramError(
        "telegram request failed",
        status_code=status,
        retry_after=retry_after,
        reason=reason,
    )


def _telegram_length(text):
    return len(text.encode("utf-16-le")) // 2


def split_telegram_message(text, limit=TELEGRAM_MESSAGE_LIMIT):
    if not text:
        return [text]
    chunks = []
    remaining = text
    while remaining:
        if _telegram_length(remaining) <= limit:
            chunks.append(remaining)
            break
        low, high = 1, min(len(remaining), limit)
        while low < high:
            mid = (low + high + 1) // 2
            if _telegram_length(remaining[:mid]) <= limit:
                low = mid
            else:
                high = mid - 1
        size = low
        window = remaining[:size]
        cut = window.rfind("\n")
        if cut <= 0:
            cut = window.rfind(" ")
        if cut > 0:
            size = cut + 1
        chunks.append(remaining[:size])
        remaining = remaining[size:]
    return chunks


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
        response = None
        for chunk in split_telegram_message(text):
            response = self._post(
                "sendMessage", {"chat_id": chat_id, "text": chunk}
            )
        return response

    def send_document(self, chat_id, document):
        return self._post(
            "sendDocument", {"chat_id": chat_id, "document": document}
        )

    def delete_message(self, chat_id, message_id):
        return self._post(
            "deleteMessage",
            {"chat_id": chat_id, "message_id": message_id},
        )

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        boundary = f"----openscience{uuid.uuid4().hex}"
        fields = {"chat_id": str(chat_id)}
        if caption:
            fields["caption"] = caption
        parts = [
            (
                f'--{boundary}\r\nContent-Disposition: form-data; '
                f'name="{name}"\r\n\r\n{value}\r\n'
            ).encode()
            for name, value in fields.items()
        ]
        safe_name = filename.replace('"', "").replace("\r", "").replace("\n", "")
        parts.append(
            (
                f"--{boundary}\r\nContent-Disposition: form-data; "
                f'name="document"; filename="{safe_name}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode()
            + content
            + b"\r\n"
        )
        parts.append(f"--{boundary}--\r\n".encode())
        request = urllib.request.Request(
            f"{self.base_url}/bot{self.token}/sendDocument",
            data=b"".join(parts),
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}"
            },
            method="POST",
        )
        return self._execute(request)

    def refund_stars(self, user_id, telegram_payment_charge_id):
        return self._post(
            "refundStarPayment",
            {
                "user_id": user_id,
                "telegram_payment_charge_id": telegram_payment_charge_id,
            },
        )

    def get_me(self):
        try:
            response = self._post("getMe", {})
        except ValueError as exc:
            raise TelegramError("invalid bot identity", reason="telegram_rejected") from exc
        if not isinstance(response, dict) or response.get("ok") is not True:
            raise TelegramError("invalid bot identity", reason="telegram_rejected")
        return response.get("result")

    def get_star_transactions(self, offset=0, limit=100):
        response = self._post(
            "getStarTransactions", {"offset": offset, "limit": limit}
        )
        result = response.get("result") if isinstance(response, dict) else None
        transactions = (
            result.get("transactions") if isinstance(result, dict) else None
        )
        if not isinstance(transactions, list):
            raise TelegramError(
                "invalid star transactions", reason="telegram_rejected"
            )
        return transactions

    def download_file(self, file_id, limit):
        try:
            info = self._post("getFile", {"file_id": file_id})["result"]
            segments = info["file_path"].split("/")
            if any(segment in {"", ".", ".."} for segment in segments):
                raise ValueError("invalid file path")
            path = "/".join(urllib.parse.quote(segment, safe="") for segment in segments)
            url = f"{self.base_url}/file/bot{self.token}/{path}"
            with urllib.request.urlopen(url, timeout=10) as response:
                content = response.read(limit + 1)
            return content, info.get("file_size")
        except (
            KeyError, TypeError, AttributeError, ValueError, OSError, http.client.HTTPException
        ):
            raise TelegramError("telegram file download failed") from None

    def download_file_to(
        self, file_id, destination, limit, *, chunk_size=64 * 1024
    ):
        try:
            info = self._post("getFile", {"file_id": file_id})["result"]
            segments = info["file_path"].split("/")
            if any(segment in {"", ".", ".."} for segment in segments):
                raise ValueError("invalid file path")
            path = "/".join(
                urllib.parse.quote(segment, safe="") for segment in segments
            )
            url = f"{self.base_url}/file/bot{self.token}/{path}"
            total = 0
            with urllib.request.urlopen(url, timeout=10) as response:
                with open(destination, "wb") as target:
                    while True:
                        chunk = response.read(chunk_size)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > limit:
                            raise TelegramError(
                                "telegram file too large",
                                reason="telegram_file_too_large",
                            )
                        target.write(chunk)
            return total, info.get("file_size")
        except TelegramError:
            raise
        except (
            KeyError,
            TypeError,
            AttributeError,
            ValueError,
            OSError,
            http.client.HTTPException,
        ):
            raise TelegramError("telegram file download failed") from None

    def send_document_file(
        self, chat_id, filename, path, *, caption=None
    ):
        boundary = f"----openscience{uuid.uuid4().hex}"
        fields = {"chat_id": str(chat_id)}
        if caption:
            fields["caption"] = caption
        prefix = b"".join(
            (
                f'--{boundary}\r\nContent-Disposition: form-data; '
                f'name="{name}"\r\n\r\n{value}\r\n'
            ).encode()
            for name, value in fields.items()
        )
        safe_name = (
            filename.replace('"', "").replace("\r", "").replace("\n", "")
        )
        prefix += (
            f"--{boundary}\r\nContent-Disposition: form-data; "
            f'name="document"; filename="{safe_name}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        suffix = f"\r\n--{boundary}--\r\n".encode()
        size = os.path.getsize(path)
        parsed = urllib.parse.urlsplit(self.base_url)
        connection_class = (
            http.client.HTTPSConnection
            if parsed.scheme == "https"
            else http.client.HTTPConnection
        )
        connection = connection_class(
            parsed.hostname,
            parsed.port,
            timeout=10,
        )
        request_path = (
            parsed.path.rstrip("/")
            + f"/bot{self.token}/sendDocument"
        )
        try:
            connection.putrequest("POST", request_path)
            connection.putheader(
                "Content-Type", f"multipart/form-data; boundary={boundary}"
            )
            connection.putheader(
                "Content-Length", str(len(prefix) + size + len(suffix))
            )
            connection.endheaders()
            connection.send(prefix)
            with open(path, "rb") as handle:
                while True:
                    chunk = handle.read(64 * 1024)
                    if not chunk:
                        break
                    connection.send(chunk)
            connection.send(suffix)
            response = connection.getresponse()
            status = response.status
            raw = response.read()
        except (
            OSError,
            TimeoutError,
            http.client.HTTPException,
        ) as error:
            raise TelegramError(
                "telegram request uncertain",
                ambiguous=True,
                reason="telegram_outcome_uncertain",
            ) from error
        finally:
            connection.close()
        if status >= 400:
            raise _telegram_error_from_response(status, raw)
        try:
            return json.loads(raw)
        except ValueError as error:
            raise TelegramError(
                "telegram request uncertain",
                ambiguous=True,
                reason="telegram_outcome_uncertain",
            ) from error

    def _post(self, method, payload):
        request = urllib.request.Request(
            f"{self.base_url}/bot{self.token}/{method}",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        return self._execute(request)

    def _execute(self, request):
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
