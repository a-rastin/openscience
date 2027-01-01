import datetime
import hashlib
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import (  # noqa: E402
    FileReference,
    IntakeAnswer,
    IntakeDraft,
    Order,
    SyntheticDataConsent,
)
from payments.models import PaymentAttempt, PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_order_detail_shows_quote_installments_funding_and_links_evidence(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True)
    manager = get_user_model().objects.create_user(
        username="manager-110402",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110402, display_name="Detail Customer 110402"
    )
    order = Order.objects.create(
        customer=customer,
        reference="detail-order-110402",
        title="Detail order title 110402",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="unpaid"
    )
    PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=deposit,
        reference="detail-deposit-attempt-110402",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        status="settled",
        invoice_payload="detail-payload-110402",
        expires_at=NOW + datetime.timedelta(minutes=30),
    )
    source_bytes = b"%PDF-1.4\nDETAIL-SOURCE-110402\n%%EOF\n"
    source_path = root / "detail-source-110402"
    source_path.write_bytes(source_bytes)
    source = FileReference.objects.create(
        order=order,
        reference="detail-source-110402",
        purpose="proposal",
        available=True,
        storage_path=str(source_path),
        checksum=hashlib.sha256(source_bytes).hexdigest(),
        size=len(source_bytes),
        version=1,
    )
    draft = IntakeDraft.objects.create(
        customer=customer,
        order=order,
        reference="detail-draft-110402",
        offering="thesis",
        current_step="completed",
        status="completed",
    )
    IntakeAnswer.objects.create(
        draft=draft, field="title", value="Detail order title 110402"
    )
    IntakeAnswer.objects.create(
        draft=draft, field="instructions", value="Keep <latest> instructions"
    )
    IntakeAnswer.objects.create(
        draft=draft, field="proposal", value=source.reference
    )
    IntakeAnswer.objects.create(draft=draft, field="findings", value="no")
    IntakeAnswer.objects.create(draft=draft, field="data", value="no")
    wording = "Synthetic terms wording 110402"
    consent = SyntheticDataConsent.objects.create(
        order=order,
        customer=customer,
        wording=wording,
        wording_version=19,
        accepted_at=NOW,
    )

    client = Client()
    client.force_login(manager)
    page = client.get(
        reverse("admin:orders_order_change", args=[order.pk]), secure=True
    )
    assert page.status_code == 200
    html = page.content.decode()
    assert "Rush · 850 Stars · 3 days" in html
    assert "Deposit" in html
    assert "Final Payment" in html
    assert "425 Stars · 100 Wallet credits · 325 external Stars" in html
    assert "425 Stars · unpaid" in html
    assert "Instructions" in html
    assert "Keep &lt;latest&gt; instructions" in html
    source_url = reverse(
        "admin:orders_order_download_document", args=[order.pk, source.pk]
    )
    assert f'href="{source_url}"' in html
    consent_url = reverse(
        "admin:orders_syntheticdataconsent_change", args=[consent.pk]
    )
    assert f'href="{consent_url}"' in html
    assert wording in html
    assert "Version 19" in html
    assert "110402 - Detail Customer 110402" in html
    assert NOW.isoformat() in html
    assert "detail-payload-110402" not in html
    assert str(source_path) not in html

    funded_order = Order.objects.create(
        customer=customer,
        reference="detail-funded-110402",
        title="Funded order title 110402",
        researcher_name="Researcher",
        state="paid_awaiting_delivery",
        offering="paper",
        version=1,
        intake_completed=True,
    )
    funded_quote = Quote.objects.create(
        order=funded_order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=funded_quote, kind="deposit", amount=200, status="paid"
    )
    final = PaymentObligation.objects.create(
        quote=funded_quote, kind="final_payment", amount=200, status="paid"
    )
    PaymentAttempt.objects.create(
        customer=customer,
        purpose="final_payment",
        obligation=final,
        reference="detail-final-attempt-110402",
        amount_due=200,
        credit_applied=150,
        external_amount=50,
        status="settled",
        expires_at=NOW + datetime.timedelta(minutes=30),
    )
    funded_page = client.get(
        reverse("admin:orders_order_change", args=[funded_order.pk]),
        secure=True,
    )
    assert funded_page.status_code == 200
    funded_html = funded_page.content.decode()
    assert "Standard · 400 Stars · 4 days" in funded_html
    assert "200 Stars · 150 Wallet credits · 50 external Stars" in funded_html
