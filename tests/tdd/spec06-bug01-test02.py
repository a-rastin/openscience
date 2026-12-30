import pytest


class FakeResponse:
    def __init__(self, status: int, payload: dict) -> None:
        self.status = status
        self._payload = payload
        self.headers: dict = {}

    async def json(self):
        return self._payload

    def raise_for_status(self) -> None:
        if self.status >= 400:
            raise RuntimeError(f"HTTP {self.status}")

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False


class FakeHttpSession:
    response = None

    def __init__(self, *args, **kwargs) -> None:
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def post(self, url, headers=None, json=None):
        return type(self).response


@pytest.mark.asyncio
async def test_http_backend_rejects_unsuccessful_detail_responses(monkeypatch):
    import aiohttp

    from bot.backend import HttpBackend

    monkeypatch.setattr(aiohttp, "ClientSession", FakeHttpSession)
    backend = HttpBackend("http://backend.test", "bot-token")
    for status in (401, 403, 500):
        FakeHttpSession.response = FakeResponse(
            status, {"detail": "Unauthorized"}
        )
        with pytest.raises(RuntimeError, match=f"HTTP {status}"):
            await backend.acknowledge(960801, "pre_checkout_query", "")
