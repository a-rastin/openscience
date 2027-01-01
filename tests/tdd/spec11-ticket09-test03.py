import datetime
import json
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_pending_refunds_show_unresolved_portions_and_original_deposit_link(monkeypatch):
    monkeypatch.setattr(clock, "now", lambda: NOW)
    manager = get_user_model().objects.create_user(
        username="refund-manager-110903",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110903, display_name="Refund Customer 110903"
    )
    order = Order.objects.create(
        customer=customer,
        reference="worklist-refund-110903",
        title="Refund title 110903",
        researcher_name="Researcher",
        state="declined",
        offering="thesis_proposal",
        version=2,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=850, duration=7
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="unpaid"
    )
    work = OutboxWork.objects.create(
        work_type="refund",
        status="pending",
        effect_key="refund:worklist-refund-110903:v2",
        target_version=2,
        payload={
            "order_reference": "worklist-refund-110903",
            "telegram_id": 110903,
            "deposit_obligation_id": deposit.pk,
            "deposit_amount": 425,
        },
    )
    wallet_portion = RefundPortion.objects.create(
        work=work,
        portion_key="allocation:pending-110903",
        amount=100,
        status="pending",
    )
    receipt_portion = RefundPortion.objects.create(
        work=work,
        portion_key="receipt:pending-110903",
        telegram_payment_charge_id="refund-charge-110903",
        amount=325,
        status="pending",
    )

    client = Client()
    client.force_login(manager)

    def get_section():
        page = client.get(reverse("admin:reports_work_list"), secure=True)
        assert page.status_code == 200
        html = page.content.decode()
        start = html.index('id="pending-refunds"')
        return html[start : html.index("</section>", start)]

    work_url = reverse("admin:outbox_outboxwork_change", args=[work.pk])
    deposit_url = reverse(
        "admin:payments_paymentobligation_change", args=[deposit.pk]
    )
    section = get_section()
    assert work_url in section
    assert deposit_url in section
    assert "Original Deposit" in section
    assert "allocation:pending-110903" in section
    assert "receipt:pending-110903" in section
    assert "100 Stars" in section
    assert "325 Stars" in section
    assert "pending" in section

    wallet_portion.status = "completed"
    wallet_portion.evidence = {"state": "completed"}
    wallet_portion.save(update_fields=["status", "evidence", "updated_at"])
    section = get_section()
    assert "allocation:pending-110903" not in section
    assert "receipt:pending-110903" in section
    assert "325 Stars" in section
    assert deposit_url in section

    receipt_portion.status = "completed"
    receipt_portion.evidence = {"state": "completed"}
    receipt_portion.save(update_fields=["status", "evidence", "updated_at"])
    work.status = "completed"
    work.completed_at = NOW
    work.save(update_fields=["status", "completed_at"])
    section = get_section()
    assert work_url not in section
    assert deposit_url not in section
    assert "receipt:pending-110903" not in section
