import datetime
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
from payments.models import PaymentAttempt, PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_outstanding_amounts_separate_purposes_show_credit_and_omit_settled(monkeypatch):
    monkeypatch.setattr(clock, "now", lambda: NOW)
    manager = get_user_model().objects.create_user(
        username="outstanding-manager-110902",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110902, display_name="Outstanding Customer 110902"
    )

    def make_order(reference, state):
        return Order.objects.create(
            customer=customer,
            reference=reference,
            title=f"Title {reference}",
            researcher_name="Researcher",
            state=state,
            offering="thesis_proposal",
            version=1,
            intake_completed=True,
        )

    def make_quote(order, total, duration):
        return Quote.objects.create(
            order=order, option="standard", total=total, duration=duration
        )

    def make_attempt(
        reference,
        purpose,
        amount_due,
        credit_applied,
        external_amount,
        obligation=None,
        revision=None,
    ):
        return PaymentAttempt.objects.create(
            customer=customer,
            purpose=purpose,
            obligation=obligation,
            revision=revision,
            reference=reference,
            amount_due=amount_due,
            credit_applied=credit_applied,
            external_amount=external_amount,
            currency="XTR",
            status="pending",
            approved_at=NOW,
            expires_at=NOW + datetime.timedelta(hours=2),
        )

    pending_order = make_order(
        "outstanding-pending-110902", "awaiting_deposit"
    )
    pending_quote = make_quote(pending_order, 850, 3)
    pending_deposit = PaymentObligation.objects.create(
        quote=pending_quote, kind="deposit", amount=425, status="unpaid"
    )
    pending_final = PaymentObligation.objects.create(
        quote=pending_quote,
        kind="final_payment",
        amount=425,
        status="unpaid",
    )
    make_attempt(
        "outstanding-attempt-110902",
        "deposit",
        425,
        100,
        325,
        obligation=pending_deposit,
    )

    settled_order = make_order("outstanding-settled-110902", "accepted")
    settled_quote = make_quote(settled_order, 800, 4)
    settled_deposit = PaymentObligation.objects.create(
        quote=settled_quote, kind="deposit", amount=400, status="paid"
    )
    settled_final = PaymentObligation.objects.create(
        quote=settled_quote,
        kind="final_payment",
        amount=400,
        status="unpaid",
    )

    declined_order = make_order("outstanding-declined-110902", "declined")
    declined_quote = make_quote(declined_order, 700, 4)
    PaymentObligation.objects.create(
        quote=declined_quote, kind="deposit", amount=350, status="refunded"
    )
    declined_final = PaymentObligation.objects.create(
        quote=declined_quote,
        kind="final_payment",
        amount=350,
        status="unpaid",
    )

    revision_order = make_order(
        "outstanding-revision-110902", "delivered"
    )
    make_quote(revision_order, 600, 4)
    revision = Revision.objects.create(
        order=revision_order,
        reference="outstanding-rev-110902",
        fee=100,
        status="awaiting_fee",
        fee_settled_at=None,
        version=1,
        submitted_at=NOW - datetime.timedelta(hours=1),
        eligibility="paid",
        request_text="Revision fee request",
    )
    settled_revision_order = make_order(
        "outstanding-settled-revision-110902", "delivered"
    )
    make_quote(settled_revision_order, 500, 4)
    settled_revision = Revision.objects.create(
        order=settled_revision_order,
        reference="outstanding-settled-rev-110902",
        fee=100,
        status="awaiting_confirmation",
        fee_settled_at=NOW,
        version=1,
        submitted_at=NOW - datetime.timedelta(hours=1),
        eligibility="paid",
        request_text="Settled revision request",
    )

    client = Client()
    client.force_login(manager)
    page = client.get(reverse("admin:reports_work_list"), secure=True)
    assert page.status_code == 200
    html = page.content.decode()
    start = html.index('id="outstanding-amounts"')
    section = html[start : html.index("</section>", start)]
    rows = section.split("<tr>")

    def row_for(needle):
        return next((row for row in rows if needle in row), "")

    deposit_url = reverse(
        "admin:payments_paymentobligation_change", args=[pending_deposit.pk]
    )
    deposit_row = row_for(deposit_url)
    assert "Deposit" in deposit_row
    assert "425 Stars" in deposit_row
    assert "100 Stars" in deposit_row
    assert "325 Stars" in deposit_row
    assert "outstanding-pending-110902" in deposit_row
    assert "Outstanding Customer 110902" in deposit_row
    assert reverse("admin:orders_order_change", args=[pending_order.pk]) in deposit_row

    final_url = reverse(
        "admin:payments_paymentobligation_change", args=[pending_final.pk]
    )
    assert "Final Payment" in row_for(final_url)

    settled_deposit_url = reverse(
        "admin:payments_paymentobligation_change", args=[settled_deposit.pk]
    )
    assert settled_deposit_url not in section
    settled_final_url = reverse(
        "admin:payments_paymentobligation_change", args=[settled_final.pk]
    )
    assert settled_final_url in section
    declined_final_url = reverse(
        "admin:payments_paymentobligation_change", args=[declined_final.pk]
    )
    assert declined_final_url not in section

    revision_change = reverse(
        "admin:revisions_revision_change", args=[revision.pk]
    )
    revision_row = row_for(revision_change)
    assert "Revision fee" in revision_row
    assert "100 Stars" in revision_row
    assert "outstanding-rev-110902" in revision_row
    assert f'{revision_change}#revision-version-1' in revision_row
    settled_revision_change = reverse(
        "admin:revisions_revision_change", args=[settled_revision.pk]
    )
    assert settled_revision_change not in section
