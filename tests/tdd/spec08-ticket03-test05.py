import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.utils import timezone  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import Order  # noqa: E402
from orders.services import accept_order, edit_order_title  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402


@pytest.mark.django_db
def test_audit_failure_rolls_back_acceptance_and_leaves_the_order_editable_in_review(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-980705",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=980705, display_name="مشتری ۹۸۰۷۰۵"
    )
    order = Order.objects.create(
        customer=customer,
        reference="accept-audit-980705",
        title="عنوان نخست ۹۸۰۷۰۵",
        state="awaiting_review",
        offering="thesis_proposal",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )

    def fail_save(self, *args, **kwargs):
        raise RuntimeError("audit write failed")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    with pytest.raises(RuntimeError, match="audit write failed"):
        accept_order(
            order.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key="accept-audit-key-980705",
        )
    order.refresh_from_db()
    assert order.state == "awaiting_review"
    assert order.version == 1
    assert order.accepted_at is None
    assert order.due_at is None
    assert ManagerAction.objects.count() == 0

    monkeypatch.undo()
    updated = edit_order_title(
        customer,
        order.reference,
        1,
        "عنوان ویرایش‌شده ۹۸۰۷۰۵",
        retry_key="edit-after-audit-failure-980705",
    )
    assert updated["order"]["title"] == "عنوان ویرایش‌شده ۹۸۰۷۰۵"
    assert updated["order"]["version"] == 2
    order.refresh_from_db()
    assert order.state == "awaiting_review"
    assert order.accepted_at is None
    assert order.due_at is None
    assert order.version == 2
    assert order.title == "عنوان ویرایش‌شده ۹۸۰۷۰۵"
    assert timezone.is_aware(quote.created_at)
