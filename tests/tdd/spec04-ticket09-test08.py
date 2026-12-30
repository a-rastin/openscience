import datetime
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest
from aiogram import Bot
from aiogram.methods import SendMessage
from aiogram.types import Message
from asgiref.sync import sync_to_async

from bot.backend import HttpBackend
from bot.handlers import handle_message

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"


@pytest.fixture
def telegram(settings):
    class TelegramHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path.endswith("/getChatMember"):
                result = {"status": "member"}
            elif self.path.endswith("/getFile") and data["file_id"] == "telegram-file":
                result = {"file_path": "documents/file.pdf", "file_size": len(PDF)}
            else:
                self.send_error(404)
                return
            self.respond(json.dumps({"ok": True, "result": result}).encode())

        def do_GET(self):
            if self.path.endswith("/documents/file.pdf"):
                self.respond(PDF)
            else:
                self.send_error(404)

        def respond(self, content):
            self.send_response(200)
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    with ThreadingHTTPServer(("127.0.0.1", 0), TelegramHandler) as server:
        settings.TELEGRAM_API_BASE_URL = f"http://127.0.0.1:{server.server_port}"
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_telegram_document_registers_private_reference_and_advances_order(
    live_server, settings, tmp_path, telegram, monkeypatch
):
    from orders.models import FileReference

    settings.PRIVATE_DOCUMENT_ROOT = tmp_path
    backend = HttpBackend(live_server.url, settings.BOT_API_TOKEN)
    customer_id = 940909
    started = await backend.acknowledge(
        customer_id, "callback", "intake:start:proposal_editing"
    )
    assert started["draft"]["step"] == "proposal"
    assert not await FileReference.objects.aexists()

    async def send_message(bot, method, timeout=None):
        assert isinstance(method, SendMessage)
        return True

    async with Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA") as bot:
        monkeypatch.setattr(bot.session, "make_request", send_message)
        message = Message.model_validate(
            {
                "message_id": 1,
                "date": datetime.datetime.now(datetime.UTC),
                "chat": {"id": customer_id, "type": "private"},
                "from": {"id": customer_id, "is_bot": False, "first_name": "مشتری"},
                "document": {
                    "file_id": "telegram-file",
                    "file_unique_id": "telegram-unique-file",
                    "file_size": len(PDF),
                },
            },
            context={"bot": bot},
        )
        result = await handle_message(message, backend)

    assert result["draft"]["step"] == "comments", result
    document = await FileReference.objects.aget(
        order__reference=started["draft"]["reference"], purpose="proposal"
    )
    assert document.available
    assert document.reference != "telegram-file"
    assert result["draft"]["answers"]["proposal"] == document.reference
    assert await sync_to_async(Path(document.storage_path).read_bytes)() == PDF
