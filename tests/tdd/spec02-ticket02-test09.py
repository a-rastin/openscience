import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.conf import settings  # noqa: E402
from django.db import transaction  # noqa: E402
from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer, MutationRetry  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import Order  # noqa: E402

REFERENCE = "opaque-order-830401"
CUSTOMER_ID = 830401
INITIAL_TITLE = "عنوان نسخه چهار 830401"
EDITED_TITLE = "عنوان نسخه پنج 830401"
RETRY_KEY = "retry-830401-edit"


@pytest.mark.django_db
def test_transaction_rolls_back_title_edit_and_retry_record_together(monkeypatch):
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda sender_id: None
    )
    customer = Customer.objects.create(telegram_id=CUSTOMER_ID)
    order = Order.objects.create(
        customer=customer,
        reference=REFERENCE,
        title=INITIAL_TITLE,
        state="awaiting_review",
        offering="thesis_proposal",
        version=4,
    )
    factory = APIRequestFactory()
    view = UpdateView.as_view()

    def edit_request():
        return factory.post(
            "/private/v1/updates/",
            data={
                "display_name": "مشتری 830401",
                "chat_type": "private",
                "kind": "callback",
                "text": f"edit_title:{REFERENCE}:4",
                "title": EDITED_TITLE,
            },
            format="json",
            HTTP_AUTHORIZATION=f"Bearer {settings.BOT_API_TOKEN}",
            HTTP_X_TELEGRAM_SENDER_ID=str(CUSTOMER_ID),
            HTTP_IDEMPOTENCY_KEY=RETRY_KEY,
        )

    with pytest.raises(RuntimeError):
        with transaction.atomic():
            rolled_back = view(edit_request())
            assert rolled_back.status_code == 200
            assert rolled_back.data["order"]["version"] == 5
            raise RuntimeError("roll back incomplete request")

    order.refresh_from_db()
    assert order.title == INITIAL_TITLE
    assert order.version == 4
    assert not MutationRetry.objects.filter(retry_key=RETRY_KEY).exists()

    committed = view(edit_request())
    assert committed.status_code == 200
    assert committed.data["order"]["version"] == 5
    assert len(committed.data["pending_work_ids"]) == 1

    order.refresh_from_db()
    assert order.title == EDITED_TITLE
    assert order.version == 5
    record = MutationRetry.objects.get(retry_key=RETRY_KEY)
    assert record.action == "edit_title"
    assert record.input == {
        "reference": REFERENCE,
        "version": 4,
        "title": EDITED_TITLE,
    }
    assert record.pending_work_ids == committed.data["pending_work_ids"]
    assert record.result == committed.data

    replayed = view(edit_request())
    assert replayed.status_code == 200
    assert replayed.data == committed.data
    order.refresh_from_db()
    assert order.title == EDITED_TITLE
    assert order.version == 5
    assert MutationRetry.objects.filter(retry_key=RETRY_KEY).count() == 1
