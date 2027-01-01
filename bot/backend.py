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

    async def report_pre_checkout_outcome(
        self,
        sender_id: int,
        outcome: str,
        evidence: dict | None = None,
        update_id: int | None = None,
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

    async def report_poll(self, *, update_count: int = 0) -> dict:
        async with aiohttp.ClientSession() as session:
            async with session.post(
                f"{self._base_url}/private/v1/poller-heartbeat/",
                headers={"Authorization": f"Bearer {self._token}"},
                json={"update_count": update_count},
            ) as response:
                response.raise_for_status()
                return await response.json()

    async def report_pre_checkout_outcome(
        self,
        sender_id: int,
        outcome: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str | dict:
        body_evidence = dict(evidence or {})
        body_evidence["outcome"] = outcome
        if update_id is not None:
            body_evidence["telegram_update_id"] = update_id
        retry_key = (
            f"pre-checkout-outcome-{update_id}-{outcome}"
            if update_id is not None
            else None
        )
        return await self.acknowledge(
            sender_id,
            "pre_checkout_outcome",
            "",
            evidence=body_evidence,
            retry_key=retry_key,
        )
