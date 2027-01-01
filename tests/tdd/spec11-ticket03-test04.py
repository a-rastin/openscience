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
from referrals.models import Invitation, Reward  # noqa: E402


def _section(html, start, end=None):
    begin = html.index(start)
    if end is None:
        return html[begin:]
    return html[begin:html.index(end, begin)]


@pytest.mark.django_db
def test_customer_record_follows_owned_orders_and_distinguishes_inviter_invited_and_rewards():
    manager = get_user_model().objects.create_user(
        username="manager-110304",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    client.force_login(manager)
    inviter = Customer.objects.create(
        telegram_id=110341, display_name="History Inviter 110304"
    )
    target = Customer.objects.create(
        telegram_id=110342, display_name="History Target 110304"
    )
    invited_b = Customer.objects.create(
        telegram_id=110343, display_name="History Invited B 110304"
    )
    invited_c = Customer.objects.create(
        telegram_id=110344, display_name="History Invited C 110304"
    )
    other = Customer.objects.create(
        telegram_id=110345, display_name="History Other 110304"
    )
    empty = Customer.objects.create(
        telegram_id=110346, display_name="History Empty 110304"
    )
    first_order = Order.objects.create(
        customer=target,
        reference="history-target-first-110304",
        title="History Target First 110304",
        researcher_name="Researcher",
        state="intake",
        offering="thesis_proposal",
        intake_completed=True,
    )
    repeat_order = Order.objects.create(
        customer=target,
        reference="history-target-repeat-110304",
        title="History Target Repeat 110304",
        researcher_name="Researcher",
        state="delivered",
        offering="thesis_proposal",
        intake_completed=True,
    )
    other_order = Order.objects.create(
        customer=other,
        reference="history-other-order-110304",
        title="History Other Order 110304",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis_proposal",
        intake_completed=True,
    )
    rewarded_b_order = Order.objects.create(
        customer=invited_b,
        reference="history-reward-b-110304",
        title="History Reward B 110304",
        researcher_name="Researcher",
        state="delivered",
        offering="thesis_proposal",
        intake_completed=True,
    )
    rewarded_c_order = Order.objects.create(
        customer=invited_c,
        reference="history-reward-c-110304",
        title="History Reward C 110304",
        researcher_name="Researcher",
        state="delivered",
        offering="thesis_proposal",
        intake_completed=True,
    )
    Invitation.objects.create(inviter=inviter, invited=target)
    Invitation.objects.create(inviter=target, invited=invited_b)
    Invitation.objects.create(inviter=target, invited=invited_c)
    Reward.objects.create(
        inviter=target, order=rewarded_b_order, credits=100
    )
    Reward.objects.create(
        inviter=target, order=rewarded_c_order, credits=100
    )

    url = reverse("admin:access_customer_change", args=[target.pk])
    record = client.get(url, secure=True)
    assert record.status_code == 200
    html = record.content.decode()

    order_section = _section(
        html, "<h2>Order history</h2>", "<h2>Invitation attribution</h2>"
    )
    assert first_order.reference in order_section
    assert repeat_order.reference in order_section
    assert reverse("admin:orders_order_change", args=[first_order.pk]) in (
        order_section
    )
    assert reverse("admin:orders_order_change", args=[repeat_order.pk]) in (
        order_section
    )
    assert other_order.reference not in order_section
    assert other_order.title not in order_section

    referral_section = _section(html, "<h2>Invitation attribution</h2>")
    inviter_section = _section(
        referral_section, "<h3>Inviter</h3>", "<h3>Invited Customers</h3>"
    )
    invited_section = _section(
        referral_section,
        "<h3>Invited Customers</h3>",
        "<h3>Referral Rewards</h3>",
    )
    rewards_section = _section(
        referral_section, "<h3>Referral Rewards</h3>"
    )
    assert inviter.display_name in inviter_section
    assert reverse("admin:access_customer_change", args=[inviter.pk]) in (
        inviter_section
    )
    assert invited_b.display_name in invited_section
    assert invited_c.display_name in invited_section
    assert inviter.display_name not in invited_section
    assert target.display_name not in invited_section
    assert rewarded_b_order.reference in rewards_section
    assert rewarded_c_order.reference in rewards_section
    assert rewards_section.count("100") >= 2

    for order in (first_order, repeat_order):
        detail = client.get(
            reverse("admin:orders_order_change", args=[order.pk]),
            secure=True,
        )
        assert detail.status_code == 200
        detail_html = detail.content.decode()
        assert order.reference in detail_html
        assert order.title in detail_html

    empty_page = client.get(
        reverse("admin:access_customer_change", args=[empty.pk]),
        secure=True,
    )
    assert empty_page.status_code == 200
    empty_html = empty_page.content.decode()
    assert "No Orders" in empty_html
    assert "No inviter attribution" in empty_html
    assert "No invited Customers" in empty_html
    assert "No Referral Rewards" in empty_html
    assert first_order.reference not in empty_html
    assert rewarded_b_order.reference not in empty_html
