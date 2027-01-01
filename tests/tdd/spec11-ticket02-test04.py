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
from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402
from orders.models import (  # noqa: E402
    DeliveryAttempt,
    DocumentMirror,
    FileReference,
    Order,
    RetentionReview,
    SyntheticDataConsent,
)
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
    PaymentReconciliationCase,
)
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402
from wallet.models import (  # noqa: E402
    DiscountCode,
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.promotions import issue_discount_code  # noqa: E402
from wallet.services import adjust_wallet  # noqa: E402

NOW = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_direct_bulk_and_forged_edits_are_blocked_while_authorized_actions_still_work():
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-110204",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    other = User.objects.create_user(
        username="other-manager-110204",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    client.force_login(manager)

    customer = Customer.objects.create(
        telegram_id=110204, display_name="Protection Customer"
    )
    adjust_wallet(
        customer,
        100,
        reason="Protection setup",
        actor=manager,
        correlation_key="protect-wallet-110204",
        expected_version=0,
    )
    grant = WalletGrant.objects.get(customer=customer)
    entry = WalletLedgerEntry.objects.get(grant=grant)
    allocation = WalletAllocation.objects.create(
        grant=grant,
        attempt_reference="protect-allocation",
        amount=10,
        status="allocated",
    )
    order = Order.objects.create(
        customer=customer,
        reference="protect-order-110204",
        title="Protection Order",
        researcher_name="Researcher",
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
        reference="protect-attempt-110204",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        status="settled",
        expires_at=NOW + datetime.timedelta(minutes=30),
    )
    receipt = PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        amount=325,
        credit_applied=100,
        invoice_payload="protect-payload-110204",
        telegram_payment_charge_id="protect-charge-110204",
        evidence={},
    )
    case = PaymentReconciliationCase.objects.create(
        customer=customer,
        kind="attempt_uncertain",
        reason="protection",
        evidence_fingerprint="protect-fingerprint-110204",
    )
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:protect-110204",
        target_version=1,
        payload={},
    )
    refund_work = OutboxWork.objects.create(
        work_type="refund",
        effect_key="refund:protect-110204",
        target_version=1,
        payload={},
    )
    refund_portion = RefundPortion.objects.create(
        work=refund_work,
        portion_key="allocation:protect",
        amount=10,
    )
    file_reference = FileReference.objects.create(
        order=order,
        reference="protect-file-110204",
        purpose="source",
        version=1,
    )
    delivery_attempt = DeliveryAttempt.objects.create(
        order=order,
        file_reference=file_reference,
        work=work,
        version=1,
        recipient_telegram_id=110204,
        status="uncertain",
    )
    mirror_work = OutboxWork.objects.create(
        work_type="document_mirror",
        effect_key="document_mirror:protect-110204",
        target_version=1,
        payload={"document_reference": "protect-mirror-110204"},
    )
    mirror_reference = FileReference.objects.create(
        order=order,
        reference="protect-mirror-110204",
        purpose="source",
        version=1,
    )
    mirror = DocumentMirror.objects.create(
        file_reference=mirror_reference,
        work=mirror_work,
    )
    review = RetentionReview.objects.create(
        period_start=NOW,
        period_end=NOW + datetime.timedelta(days=30),
        reviewed_at=NOW,
        items=[],
    )
    revision = Revision.objects.create(
        order=order,
        reference="protect-revision-110204",
    )
    consent = SyntheticDataConsent.objects.create(
        order=order,
        customer=customer,
        wording="Protection consent",
        wording_version=1,
    )
    action = ManagerAction.objects.get(
        correlation_key="protect-wallet-110204"
    )
    discount = issue_discount_code(
        code="PROTECT110204",
        amount=10,
        actor=manager,
        correlation_key="protect-discount-110204",
    )
    protected = [
        ("audit_manageraction", action, "operation", "tampered"),
        ("wallet_walletgrant", grant, "amount", 9999),
        ("wallet_walletledgerentry", entry, "amount", 9999),
        ("wallet_walletallocation", allocation, "status", "spent"),
        ("payments_paymentobligation", obligation, "status", "unpaid"),
        ("payments_paymentreceipt", receipt, "amount", 9999),
        ("payments_paymentattempt", attempt, "status", "pending"),
        (
            "payments_paymentreconciliationcase",
            case,
            "status",
            "resolved",
        ),
        ("outbox_outboxwork", work, "status", "completed"),
        ("outbox_refundportion", refund_portion, "status", "completed"),
        ("orders_order", order, "state", "delivered"),
        ("revisions_revision", revision, "status", "delivered"),
        ("orders_deliveryattempt", delivery_attempt, "status", "confirmed"),
        ("orders_documentmirror", mirror, "channel_id", "tampered"),
        ("orders_retentionreview", review, "items", ["tampered"]),
        (
            "orders_syntheticdataconsent",
            consent,
            "wording",
            "tampered",
        ),
    ]
    for model_name, obj, field, tampered in protected:
        original = getattr(obj, field)
        changelist_url = reverse(f"admin:{model_name}_changelist")
        add_url = reverse(f"admin:{model_name}_add")
        change_url = reverse(f"admin:{model_name}_change", args=[obj.pk])
        delete_url = reverse(f"admin:{model_name}_delete", args=[obj.pk])

        assert client.get(changelist_url, secure=True).status_code == 200
        assert client.get(add_url, secure=True).status_code == 403
        assert (
            client.post(
                change_url,
                {field: tampered, "_save": "Save"},
                secure=True,
            ).status_code
            == 403
        )
        delete_response = client.post(
            delete_url, {"post": "yes"}, secure=True
        )
        if model_name == "orders_retentionreview":
            assert delete_response.status_code in (403, 409)
        else:
            assert delete_response.status_code == 403
        bulk = client.post(
            changelist_url,
            {
                "action": "delete_selected",
                "_selected_action": [str(obj.pk)],
                "post": "yes",
            },
            secure=True,
        )
        assert bulk.status_code in (200, 302, 400, 403)
        obj.refresh_from_db()
        assert getattr(obj, field) == original
        assert obj.__class__.objects.filter(pk=obj.pk).exists()

    discount_changelist = reverse("admin:wallet_discountcode_changelist")
    discount_delete = reverse(
        "admin:wallet_discountcode_delete", args=[discount.pk]
    )
    assert (
        client.get(
            reverse("admin:wallet_discountcode_add"), secure=True
        ).status_code
        == 200
    )
    assert (
        client.post(discount_delete, {"post": "yes"}, secure=True).status_code
        == 403
    )
    assert (
        client.post(
            discount_changelist,
            {
                "action": "delete_selected",
                "_selected_action": [str(discount.pk)],
                "post": "yes",
            },
            secure=True,
        ).status_code
        in (200, 302, 400, 403)
    )
    assert DiscountCode.objects.filter(pk=discount.pk).exists()

    action.operation = "tampered"
    with pytest.raises(ValueError):
        action.save()
    with pytest.raises(ValueError):
        action.delete()
    with pytest.raises(ValueError):
        ManagerAction.objects.filter(pk=action.pk).update(operation="tampered")
    with pytest.raises(ValueError):
        ManagerAction.objects.filter(pk=action.pk).delete()
    action.refresh_from_db()
    assert action.operation == "adjust_wallet"

    rate = Rate.objects.get(offering__key="thesis", degree__key="phd")
    rate_terms = {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    }
    rate_url = reverse("admin:catalog_rate_change", args=[rate.pk])
    forged_rate = client.post(
        rate_url,
        {
            "base_price": "3500",
            "rush_surcharge": "1000",
            "standard_days": "20",
            "rush_days": "6",
            "version": str(rate_terms["version"]),
            "correlation_key": "protect-rate-action-110204",
            "reason": "Authorized price edit",
            "manager_id": str(other.pk),
            "actor": other.username,
            "_save": "Save",
        },
        secure=True,
    )
    assert forged_rate.status_code == 302
    rate.refresh_from_db()
    assert rate.base_price == 3500
    assert rate.offering_id and rate.degree_id
    assert rate.offering.key == "thesis"
    assert rate.degree.key == "phd"
    rate_action = ManagerAction.objects.get(
        correlation_key="protect-rate-action-110204"
    )
    assert rate_action.manager_id == manager.pk
    assert rate_action.manager_id != other.pk

    accept_url = reverse("admin:orders_order_accept", args=[order.pk])
    forged_accept = client.post(
        accept_url,
        {
            "expected_version": "1",
            "correlation_key": "protect-order-accept-110204",
            "reason": "Authorized acceptance",
            "manager_id": str(other.pk),
            "actor": other.username,
        },
        secure=True,
    )
    assert forged_accept.status_code == 302
    order.refresh_from_db()
    assert order.state == "accepted"
    assert order.version == 2
    order_action = ManagerAction.objects.get(
        correlation_key="protect-order-accept-110204"
    )
    assert order_action.manager_id == manager.pk
    assert order_action.manager_id != other.pk
