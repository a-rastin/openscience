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
from revisions.models import Revision  # noqa: E402

NOW = datetime.datetime(2027, 1, 5, 10, 0, tzinfo=datetime.UTC)
CONFIRMED_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
PAST = datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC)
FUTURE = datetime.datetime(2027, 1, 7, 10, 0, tzinfo=datetime.UTC)


def has_index(model, fields):
    return any(
        list(index.fields) == fields
        for index in model._meta.indexes
    )


@pytest.mark.django_db
def test_work_lists_filter_mixed_records_by_state_and_deadline_with_indexes(monkeypatch):
    monkeypatch.setattr(clock, "now", lambda: NOW)
    manager = get_user_model().objects.create_user(
        username="filter-manager-110905",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110905, display_name="Filter Customer 110905"
    )

    def make_order(reference, state, due_at=None):
        return Order.objects.create(
            customer=customer,
            reference=reference,
            title=f"Title {reference}",
            researcher_name="Researcher",
            state=state,
            offering="paper",
            version=1,
            intake_completed=True,
            due_at=due_at,
        )

    def make_revision(order, reference, status, due_at):
        return Revision.objects.create(
            order=order,
            reference=reference,
            fee=0,
            status=status,
            eligibility="free",
            version=1,
            submitted_at=datetime.datetime(
                2027, 1, 1, 9, 0, tzinfo=datetime.UTC
            ),
            fee_settled_at=CONFIRMED_AT,
            confirmed_at=CONFIRMED_AT,
            due_at=due_at,
            request_text=f"Text {reference}",
        )

    make_order("filter-accepted-overdue-110905", "accepted", PAST)
    make_order("filter-accepted-future-110905", "accepted", FUTURE)
    make_order("filter-accepted-none-110905", "accepted")
    make_order("filter-review-overdue-110905", "awaiting_review", PAST)
    revision_order = make_order("filter-revision-order-110905", "delivered")
    upcoming_order = make_order(
        "filter-upcoming-revision-order-110905", "delivered"
    )
    awaiting_order = make_order(
        "filter-awaiting-revision-order-110905", "delivered"
    )
    make_revision(
        revision_order, "filter-rev-overdue-110905", "confirmed", PAST
    )
    make_revision(
        upcoming_order, "filter-rev-upcoming-110905", "confirmed", FUTURE
    )
    make_revision(
        awaiting_order,
        "filter-rev-awaiting-110905",
        "awaiting_confirmation",
        PAST,
    )

    client = Client()
    client.force_login(manager)
    url = reverse("admin:reports_work_list")

    def section_of(html, section_id):
        start = html.index(f'id="{section_id}"')
        return html[start : html.index("</section>", start)]

    filtered = client.get(
        url, {"state": "accepted", "deadline": "overdue"}, secure=True
    )
    assert filtered.status_code == 200
    html = filtered.content.decode()
    overdue_orders = section_of(html, "overdue-orders")
    assert "filter-accepted-overdue-110905" in overdue_orders
    assert "filter-accepted-future-110905" not in overdue_orders
    assert "filter-accepted-none-110905" not in overdue_orders
    assert "filter-review-overdue-110905" not in overdue_orders
    assert "filter-accepted-future-110905" not in section_of(
        html, "unfulfilled-orders"
    )
    assert "filter-rev-overdue-110905" not in section_of(
        html, "overdue-revisions"
    )

    revision_filter = client.get(
        url, {"state": "confirmed", "deadline": "overdue"}, secure=True
    )
    assert revision_filter.status_code == 200
    overdue_revisions = section_of(
        revision_filter.content.decode(), "overdue-revisions"
    )
    assert "filter-rev-overdue-110905" in overdue_revisions
    assert "filter-rev-upcoming-110905" not in overdue_revisions
    assert "filter-rev-awaiting-110905" not in overdue_revisions

    none_filter = client.get(url, {"deadline": "none"}, secure=True)
    assert none_filter.status_code == 200
    unfulfilled = section_of(
        none_filter.content.decode(), "unfulfilled-orders"
    )
    assert "filter-accepted-none-110905" in unfulfilled
    assert "filter-accepted-future-110905" not in unfulfilled

    invalid = client.get(url, {"deadline": "not-a-filter"}, secure=True)
    assert invalid.status_code == 400

    assert has_index(Order, ["state", "due_at"])
    assert has_index(Revision, ["status", "due_at"])
