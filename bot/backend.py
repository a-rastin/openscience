from typing import Protocol

import aiohttp


class Backend(Protocol):
    async def acknowledge(
        self, sender_id: int, kind: str, text: str
    ) -> str | dict: ...


class HttpBackend:
    def __init__(self, base_url: str, token: str) -> None:
        self._base_url = base_url.rstrip("/")
        self._token = token

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        async with aiohttp.ClientSession() as session:
            async with session.post(
                f"{self._base_url}/private/v1/updates/",
                headers={
                    "Authorization": f"Bearer {self._token}",
                    "X-Telegram-Sender-Id": str(sender_id),
                },
                json={"kind": kind, "text": text},
            ) as response:
                response.raise_for_status()
                payload = await response.json()
                return payload
