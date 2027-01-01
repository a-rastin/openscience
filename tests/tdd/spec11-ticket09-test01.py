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
from revisions.models import Revision, RevisionVersion  # noqa: E402

NOW = datetime.datetime(2027, 1, 6, 10, 0, tzinfo=datetime.UTC)
CONFIRMED_AT = datetime.datetime(2026, 12, 31, 10, 0, tzinfo=datetime.UTC)
OVERDUE_AT = datetime.datetime(2027, 1, 5, 10, 0, tzinfo=datetime.UTC)
FUTURE_AT = datetime.datetime(2027, 1, 7, 10, 0, tzinfo=datetime.UTC)
DEADLINE = "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f5 \u06f1\u06f3:\u06f3\u06f0"


@pytest.mark.django_db
def test_overdue_revision_links_to_exact_revision_version_with_tehran_deadline(monkeypatch):
    monkeypatch.setattr(clock, "now", lambda: NOW)
    manager = get_user_model().objects.create_user(
        username="worklist-manager-110901",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110901, display_name="Worklist Customer 110901"
    )
    order = Order.objects.create(
        customer=customer,
        reference="worklist-order-110901",
        title="Worklist title 110901",
        researcher_name="Researcher",
        state="delivered",
        offering="paper",
        version=2,
        intake_completed=True,
    )
    future_order = Order.objects.create(
        customer=customer,
        reference="worklist-future-order-110901",
        title="Future revision order 110901",
        researcher_name="Researcher",
        state="delivered",
        offering="paper",
        version=2,
        intake_completed=True,
    )

    def make_revision(target_order, reference, status, version, due_at):
        revision = Revision.objects.create(
            order=target_order,
            reference=reference,
            fee=350,
            status=status,
            eligibility="paid",
            version=version,
            submitted_at=datetime.datetime(
                2026, 12, 31, 9, 0, tzinfo=datetime.UTC
            ),
            fee_settled_at=CONFIRMED_AT,
            confirmed_at=CONFIRMED_AT,
            due_at=due_at,
            request_text=f"Revision text {reference}",
        )
        if version > 1:
            RevisionVersion.objects.create(
                revision=revision,
                version=1,
                request_text="Earlier text",
                submitted_at=datetime.datetime(
                    2026, 12, 31, 9, 0, tzinfo=datetime.UTC
                ),
            )
        RevisionVersion.objects.create(
            revision=revision,
            version=version,
            request_text=f"Revision text {reference}",
            submitted_at=datetime.datetime(
                2026, 12, 31, 9, 30, tzinfo=datetime.UTC
            ),
        )
        return revision

    make_revision(order, "rev-delivered-110901", "delivered", 1, OVERDUE_AT)
    overdue = make_revision(
        order, "rev-overdue-110901", "confirmed", 2, OVERDUE_AT
    )
    make_revision(
        future_order, "rev-future-110901", "confirmed", 1, FUTURE_AT
    )

    client = Client()
    client.force_login(manager)
    page = client.get(reverse("admin:reports_work_list"), secure=True)
    assert page.status_code == 200
    html = page.content.decode()
    start = html.index('id="overdue-revisions"')
    end = html.index("</section>", start)
    section = html[start:end]
    assert "rev-overdue-110901" in section
    assert "Version 2" in section
    assert "worklist-order-110901" in section
    assert DEADLINE in section
    change_url = reverse(
        "admin:revisions_revision_change", args=[overdue.pk]
    )
    assert f'href="{change_url}#revision-version-2"' in section
    assert "rev-delivered-110901" not in section
    assert "rev-future-110901" not in section
