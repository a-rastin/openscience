import uuid
from typing import Protocol

import aiohttp


class BackendResult(dict):
    def __init__(self, *args, update_status: str | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self.update_status = update_status


class Backend(Protocol):
    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
        retry_key: str | None = None,
    ) -> str | dict: ...


class HttpBackend:
    def __init__(self, base_url: str, token: str) -> None:
        self._base_url = base_url.rstrip("/")
        self._token = token

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
        retry_key: str | None = None,
    ) -> str | dict:
        body = {"kind": kind, "text": text, **(evidence or {})}
        if retry_key is None:
            retry_key = (
                f"telegram-update-{update_id}"
                if update_id is not None
                else uuid.uuid4().hex
            )
        headers = {
            "Authorization": f"Bearer {self._token}",
            "X-Telegram-Sender-Id": str(sender_id),
            "Idempotency-Key": retry_key,
        }
        if update_id is not None:
            body["update_id"] = update_id
            headers["X-Telegram-Update-Id"] = str(update_id)
        async with aiohttp.ClientSession() as session:
            async with session.post(
                f"{self._base_url}/private/v1/updates/",
                headers=headers,
                json=body,
            ) as response:
                update_status = response.headers.get(
                    "X-Telegram-Update-Status"
                )
                if update_status is None:
                    update_status = (
                        "failed" if response.status >= 500 else "completed"
                    )
                try:
                    payload = await response.json()
                except (aiohttp.ContentTypeError, ValueError):
                    response.raise_for_status()
                    raise
                if response.status >= 400 and not (
                    isinstance(payload, dict)
                    and isinstance(payload.get("reason"), str)
                    and isinstance(payload.get("action"), str)
                ):
                    response.raise_for_status()
                if isinstance(payload, dict):
                    return BackendResult(
                        payload, update_status=update_status
                    )
                return payload
