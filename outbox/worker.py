import secrets
from datetime import timedelta

from django.conf import settings
from django.db import transaction

from outbox import clock
from outbox.models import OutboxWork
from outbox.telegram import TelegramAdapter


def claim_work(work_id, *, now=None, lease_seconds=None):
    now = now or clock.now()
    if lease_seconds is None:
        lease_seconds = settings.OUTBOX_LEASE_SECONDS
    token = secrets.token_hex(16)
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if work.completed_at is not None:
            return None, work
        if (
            work.claim_token
            and work.lease_expires_at is not None
            and work.lease_expires_at > now
        ):
            return None, work
        work.claim_token = token
        work.lease_expires_at = now + timedelta(seconds=lease_seconds)
        work.save(update_fields=["claim_token", "lease_expires_at"])
        return token, work


def process_outbox_work(work_id, *, telegram=None, now=None):
    now = now or clock.now()
    token, work = claim_work(work_id, now=now)
    if token is None:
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
        if locked.completed_at is not None or locked.claim_token != token:
            return locked
        locked.attempt_count += 1
        locked.completed_at = now
        locked.lease_expires_at = None
        locked.claim_token = None
        locked.save(
            update_fields=[
                "attempt_count",
                "completed_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
    return locked
