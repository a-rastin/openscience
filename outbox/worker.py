from django.db import transaction

from outbox import clock
from outbox.models import OutboxWork
from outbox.telegram import TelegramAdapter


def process_outbox_work(work_id, *, telegram=None, now=None):
    now = now or clock.now()
    work = OutboxWork.objects.get(pk=work_id)
    if work.completed_at is not None:
        return work
    if work.work_type not in {"notification", "file_release"}:
        raise ValueError(f"unsupported work type: {work.work_type}")

    payload = work.payload if isinstance(work.payload, dict) else {}
    telegram_id = payload.get("telegram_id")
    if isinstance(telegram_id, bool) or not isinstance(telegram_id, int):
        raise ValueError("invalid telegram recipient")

    adapter = telegram or TelegramAdapter()
    if work.work_type == "notification":
        text = payload.get("text")
        if not isinstance(text, str) or not text:
            raise ValueError("invalid notification payload")
        adapter.send_message(telegram_id, text)
    else:
        document = payload.get("document_reference") or payload.get("document")
        if not isinstance(document, str) or not document:
            raise ValueError("invalid file release payload")
        adapter.send_document(telegram_id, document)

    with transaction.atomic():
        locked = OutboxWork.objects.select_for_update().get(pk=work_id)
        if locked.completed_at is not None:
            return locked
        locked.attempt_count += 1
        locked.completed_at = now
        locked.lease_expires_at = None
        locked.save(
            update_fields=["attempt_count", "completed_at", "lease_expires_at"]
        )
    return locked
