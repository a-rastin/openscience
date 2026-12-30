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
from django.test import Client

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
@pytest.mark.django_db
async def test_telegram_document_registers_private_reference_and_advances_order(
    settings, tmp_path, telegram, monkeypatch
):
    from orders.models import FileReference

    settings.PRIVATE_DOCUMENT_ROOT = tmp_path
    customer_id = 940909

    class DjangoBackend:
        async def acknowledge(
            self, sender_id, kind, text, evidence=None, *, retry_key=None
        ):
            response = await sync_to_async(Client().post)(
                "/private/v1/updates/",
                {"kind": kind, "text": text, **(evidence or {})},
                content_type="application/json",
                headers={
                    "Authorization": f"Bearer {settings.BOT_API_TOKEN}",
                    "X-Telegram-Sender-Id": str(sender_id),
                    "Idempotency-Key": retry_key,
                },
            )
            return response.json()

    backend = DjangoBackend()
    started = await backend.acknowledge(
        customer_id, "callback", "intake:start:proposal_editing", retry_key="start-order"
    )
    assert started["draft"]["step"] == "proposal"
    order_reference = started["draft"]["reference"]
    assert not await FileReference.objects.filter(order__reference=order_reference).aexists()

    async def send_message(bot, method, timeout=None):
        assert isinstance(method, SendMessage)
        return True

    async with Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA") as bot:
        monkeypatch.setattr(bot.session, "make_request", send_message)

        def document_message(message_id, caption=None):
            return Message.model_validate(
                {
                    "message_id": message_id,
                    "date": datetime.datetime.now(datetime.UTC),
                    "chat": {"id": customer_id, "type": "private"},
                    "from": {"id": customer_id, "is_bot": False, "first_name": "مشتری"},
                    "document": {
                        "file_id": "telegram-file",
                        "file_unique_id": "telegram-unique-file",
                        "file_size": len(PDF),
                    },
                    "caption": caption,
                },
                context={"bot": bot},
            )

        original = await handle_message(document_message(1), backend, update_id=1)
        assert original["draft"]["step"] == "comments", original
        comments = await handle_message(
            document_message(2, "اصلاحات نهایی"), backend, update_id=2
        )

    assert comments["draft"]["step"] == "instructions", comments
    document = await FileReference.objects.aget(
        order__reference=order_reference, purpose="proposal"
    )
    comments_file = await FileReference.objects.aget(
        order__reference=order_reference, purpose="comments"
    )
    assert document.available
    assert document.reference != "telegram-file"
    assert comments["draft"]["answers"] == {
        "proposal": document.reference,
        "comments": "اصلاحات نهایی",
        "comments_file": comments_file.reference,
    }
    assert await sync_to_async(Path(document.storage_path).read_bytes)() == PDF
