import datetime
import hashlib
import json
import logging
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import DatabaseError  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import DocumentMirror, FileReference, Order  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402


class RecordingTelegram:
    def __init__(self):
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content, caption))
        return {"ok": True, "result": {"message_id": 901}}


@pytest.mark.django_db
def test_audit_logs_and_channel_captions_redact_sensitive_input_and_preserve_safe_ids(
    settings, tmp_path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    manager = get_user_model().objects.create_user(
        username="manager-110203",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client(raise_request_exception=False)
    client.force_login(manager)

    sensitive_name = "Redaction Customer Alpha 110203"
    sensitive_title = "Redaction Research Title 110203"
    sensitive_research = "Redaction research content 110203"
    sensitive_email = "redaction110203@example.com"
    sensitive_token = "redaction-token-110203"
    sensitive_payload = "payment-payload-secret-110203"
    sensitive_charge = "charge-secret-110203"
    forbidden = (
        sensitive_name,
        sensitive_title,
        sensitive_research,
        sensitive_email,
        sensitive_token,
        sensitive_payload,
        sensitive_charge,
    )

    customer = Customer.objects.create(
        telegram_id=110203, display_name=sensitive_name
    )
    order = Order.objects.create(
        customer=customer,
        reference="order-redaction-110203",
        title=sensitive_title,
        researcher_name="Redaction Researcher 110203",
        state="awaiting_review",
        offering="thesis_proposal",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    obligation = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=obligation,
        reference="attempt-redaction-110203",
        invoice_payload=sensitive_payload,
        amount_due=425,
        credit_applied=0,
        external_amount=425,
        currency="XTR",
        status="settled",
        expires_at=datetime.datetime(
            2026, 10, 1, 12, 30, tzinfo=datetime.UTC
        ),
    )
    PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        currency="XTR",
        amount=425,
        credit_applied=0,
        invoice_payload=sensitive_payload,
        telegram_payment_charge_id=sensitive_charge,
        provider_payment_charge_id=f"provider-{sensitive_charge}",
        evidence={"email": sensitive_email, "payload": sensitive_payload},
    )

    Revision.objects.create(
        order=order,
        reference="revision-redaction-110203",
        request_text=sensitive_research,
        status="awaiting_confirmation",
    )
    accept_url = reverse("admin:orders_order_accept", args=[order.pk])
    accepted = client.post(
        accept_url,
        {
            "expected_version": "1",
            "correlation_key": "redaction-order-accept-110203",
            "reason": (
                f"Reviewed for {sensitive_email} token={sensitive_token}"
            ),
        },
        secure=True,
    )
    assert accepted.status_code == 302

    adjust_url = reverse(
        "admin:access_customer_adjust_wallet", args=[customer.pk]
    )
    adjusted = client.post(
        adjust_url,
        {
            "operation": "credit",
            "amount": "100",
            "reason": (
                f"Credit for {sensitive_email} secret-token-{sensitive_token}"
            ),
            "expected_version": "0",
            "correlation_key": "redaction-wallet-adjust-110203",
        },
        secure=True,
    )
    assert adjusted.status_code == 302

    actions = list(
        ManagerAction.objects.filter(
            correlation_key__in=[
                "redaction-order-accept-110203",
                "redaction-wallet-adjust-110203",
            ]
        ).order_by("id")
    )
    assert len(actions) == 2
    order_action, wallet_action = actions
    assert "Reviewed for" in order_action.reason
    assert "Credit for" in wallet_action.reason
    assert order_action.before["order_reference"] == order.reference
    assert order_action.after["order_reference"] == order.reference
    assert wallet_action.target_type == "customer"
    assert wallet_action.target_id == str(customer.pk)
    serialized = json.dumps(
        [
            {
                "correlation_key": action.correlation_key,
                "target_type": action.target_type,
                "target_id": action.target_id,
                "operation": action.operation,
                "reason": action.reason,
                "before": action.before,
                "after": action.after,
            }
            for action in actions
        ],
        ensure_ascii=False,
    )
    for value in forbidden:
        assert value not in serialized
    history = client.get(
        reverse("admin:audit_manageraction_changelist"), secure=True
    )
    assert history.status_code == 200
    history_html = history.content.decode()
    assert order_action.correlation_key in history_html
    assert wallet_action.correlation_key in history_html
    for value in forbidden:
        assert value not in history_html

    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.PRIVATE_DOCUMENT_ROOT.mkdir(parents=True)
    document_bytes = b"%PDF-1.4\nREDACTION TEST\n%%EOF\n"
    document_reference = "redaction-caption-document-110203"
    document_path = settings.PRIVATE_DOCUMENT_ROOT / document_reference
    document_path.write_bytes(document_bytes)
    document = FileReference.objects.create(
        order=order,
        reference=document_reference,
        purpose=f"Secret purpose {sensitive_email}",
        storage_path=str(document_path),
        checksum=hashlib.sha256(document_bytes).hexdigest(),
        size=len(document_bytes),
        available=True,
        version=1,
    )
    work_now = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
    work = OutboxWork.objects.create(
        work_type="document_mirror",
        status="pending",
        effect_key=f"document_mirror:{document_reference}",
        target_version=1,
        payload={
            "order_reference": order.reference,
            "document_reference": document.reference,
            "version": 1,
            "purpose": document.purpose,
        },
        next_retry_at=work_now,
    )
    DocumentMirror.objects.create(file_reference=document, work=work)
    settings.STAFF_CHANNEL_ID = "-100staff"
    settings.PRIVATE_CHANNEL_ID = "-100staff"
    telegram = RecordingTelegram()
    completed = process_outbox_work(
        work.pk,
        telegram=telegram,
        now=work_now,
    )
    assert completed.status == "completed"
    assert len(telegram.uploads) == 1
    caption = telegram.uploads[0][3]
    assert "v1" in caption
    assert "file" in caption
    assert "Secret purpose" not in caption
    for value in forbidden:
        assert value not in caption
    assert order.reference not in caption

    def fail_save(self, *args, **kwargs):
        raise DatabaseError(
            f"audit write failed for {sensitive_name} {sensitive_email} "
            f"token={sensitive_token} payload={sensitive_payload}"
        )

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    failed_adjust = client.post(
        adjust_url,
        {
            "operation": "credit",
            "amount": "25",
            "reason": "Second credit",
            "expected_version": "1",
            "correlation_key": "redaction-wallet-failure-110203",
        },
        secure=True,
    )
    assert failed_adjust.status_code == 503
    rate = (
        Order._meta.apps.get_model("catalog", "Rate")
        .objects.filter(offering__key="thesis", degree__key="phd")
        .first()
    )
    failed_rate = client.post(
        reverse("admin:catalog_rate_change", args=[rate.pk]),
        {
            "base_price": "3400",
            "rush_surcharge": "1000",
            "standard_days": "20",
            "rush_days": "6",
            "version": str(rate.version),
            "correlation_key": "redaction-rate-failure-110203",
            "reason": "Pricing review",
            "_save": "Save",
        },
        secure=True,
    )
    assert failed_rate.status_code == 503
    for value in forbidden:
        assert value not in caplog.text
    assert not ManagerAction.objects.filter(
        correlation_key__in=[
            "redaction-wallet-failure-110203",
            "redaction-rate-failure-110203",
        ]
    ).exists()
