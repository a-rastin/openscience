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

BEFORE = datetime.datetime(2027, 1, 5, 9, 59, 59, tzinfo=datetime.UTC)
AT = datetime.datetime(2027, 1, 5, 10, 0, 0, tzinfo=datetime.UTC)
AFTER = datetime.datetime(2027, 1, 5, 10, 0, 1, tzinfo=datetime.UTC)
CONFIRMED_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
DEADLINE = "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f5 \u06f1\u06f3:\u06f3\u06f0"


@pytest.mark.django_db
def test_unfulfilled_and_overdue_queues_compare_deadlines_with_controlled_clock(monkeypatch):
    now = {"value": BEFORE}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    manager = get_user_model().objects.create_user(
        username="deadline-manager-110904",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110904, display_name="Deadline Customer 110904"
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

    make_order("deadline-review-110904", "awaiting_review")
    make_order("deadline-boundary-110904", "accepted", AT)
    make_order(
        "deadline-overdue-110904",
        "accepted",
        datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC),
    )
    make_order(
        "deadline-declined-110904",
        "declined",
        datetime.datetime(2027, 1, 2, 10, 0, tzinfo=datetime.UTC),
    )
    delivered_order = make_order(
        "deadline-delivered-110904",
        "delivered",
        datetime.datetime(2027, 1, 2, 10, 0, tzinfo=datetime.UTC),
    )
    revision_order = make_order("deadline-revision-order-110904", "delivered")
    delivered_revision_order = make_order(
        "deadline-delivered-revision-order-110904", "delivered"
    )
    make_revision(delivered_order, "deadline-rev-boundary-110904", "confirmed", AT)
    make_revision(
        revision_order,
        "deadline-rev-overdue-110904",
        "confirmed",
        datetime.datetime(2027, 1, 4, 10, 0, tzinfo=datetime.UTC),
    )
    make_revision(
        delivered_revision_order,
        "deadline-rev-delivered-110904",
        "delivered",
        datetime.datetime(2027, 1, 2, 10, 0, tzinfo=datetime.UTC),
    )

    client = Client()
    client.force_login(manager)

    def read_sections(moment):
        now["value"] = moment
        page = client.get(reverse("admin:reports_work_list"), secure=True)
        assert page.status_code == 200
        html = page.content.decode()

        def section(section_id):
            start = html.index(f'id="{section_id}"')
            return html[start : html.index("</section>", start)]

        return (
            section("unfulfilled-orders"),
            section("overdue-orders"),
            section("overdue-revisions"),
        )

    unfulfilled, overdue_orders, overdue_revisions = read_sections(BEFORE)
    assert "deadline-review-110904" in unfulfilled
    assert "deadline-boundary-110904" in unfulfilled
    assert "deadline-overdue-110904" not in unfulfilled
    assert "deadline-declined-110904" not in unfulfilled
    assert "deadline-delivered-110904" not in unfulfilled
    assert "deadline-overdue-110904" in overdue_orders
    assert "deadline-boundary-110904" not in overdue_orders
    assert "deadline-declined-110904" not in overdue_orders
    assert "deadline-delivered-110904" not in overdue_orders
    assert "deadline-rev-overdue-110904" in overdue_revisions
    assert "deadline-rev-boundary-110904" not in overdue_revisions
    assert "deadline-rev-delivered-110904" not in overdue_revisions

    unfulfilled, overdue_orders, overdue_revisions = read_sections(AT)
    assert "deadline-boundary-110904" in unfulfilled
    assert "deadline-boundary-110904" not in overdue_orders
    assert "deadline-rev-boundary-110904" not in overdue_revisions

    unfulfilled, overdue_orders, overdue_revisions = read_sections(AFTER)
    assert "deadline-boundary-110904" not in unfulfilled
    assert "deadline-boundary-110904" in overdue_orders
    assert DEADLINE in overdue_orders
    assert "deadline-rev-boundary-110904" in overdue_revisions
