import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402
from django.utils import timezone  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import Order  # noqa: E402
from referrals.models import Invitation, InvitationLink, Reward  # noqa: E402
from wallet.models import WalletGrant  # noqa: E402
from wallet.services import adjust_wallet, wallet_balance  # noqa: E402

NOW = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_profile_edit_ignores_forged_identity_wallet_deposit_and_invitation_fields():
    manager = get_user_model().objects.create_user(
        username="manager-110303",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    inviter = Customer.objects.create(
        telegram_id=110331, display_name="Inviter 110303"
    )
    target = Customer.objects.create(
        telegram_id=110303,
        display_name="Target 110303",
        first_deposit_settled_at=NOW,
    )
    invited = Customer.objects.create(
        telegram_id=110332, display_name="Invited 110303"
    )
    adjust_wallet(
        target,
        100,
        reason="Opening credit",
        actor=manager,
        correlation_key="customer-profile-wallet-110303",
        expected_version=0,
    )
    target.refresh_from_db()
    link = InvitationLink.objects.create(
        customer=target, token="keep-invitation-token-110303"
    )
    incoming = Invitation.objects.create(inviter=inviter, invited=target)
    outgoing = Invitation.objects.create(inviter=target, invited=invited)
    order = Order.objects.create(
        customer=invited,
        reference="forged-history-order-110303",
        title="Invited Order 110303",
        researcher_name="Researcher 110303",
        state="delivered",
        offering="thesis_proposal",
        intake_completed=True,
    )
    reward_grant = WalletGrant.objects.create(
        customer=target,
        source_reference="referral-reward:forged-history-order-110303",
        amount=100,
        offering_scope=[],
    )
    reward = Reward.objects.create(
        inviter=target,
        order=order,
        grant=reward_grant,
        credits=100,
    )
    client = Client()
    client.force_login(manager)
    change_url = reverse("admin:access_customer_change", args=[target.pk])
    profile_url = reverse(
        "admin:access_customer_edit_profile", args=[target.pk]
    )
    balance_before = wallet_balance(target)
    expected_wallet_version = target.wallet_version

    direct = client.post(
        change_url,
        {
            "display_name": "Direct Forged 110303",
            "telegram_id": "999110303",
            "_save": "Save",
        },
        secure=True,
    )
    assert direct.status_code == 403
    target.refresh_from_db()
    assert target.display_name == "Target 110303"
    assert target.telegram_id == 110303

    profiled = client.post(
        profile_url,
        {
            "display_name": "Profile Updated 110303",
            "expected_version": "1",
            "correlation_key": "customer-profile-forged-110303",
            "reason": "Profile update",
            "telegram_id": "999110303",
            "first_deposit_settled_at": "2030-01-01T00:00:00Z",
            "wallet_version": "77",
            "available": "999999",
            "allocated": "999999",
            "inviter": str(inviter.pk),
            "invited": str(inviter.pk),
            "token": "forged-token-110303",
            "grant": str(inviter.pk),
            "reward_order": str(order.pk),
        },
        secure=True,
    )
    assert profiled.status_code == 302
    target.refresh_from_db()
    assert target.display_name == "Profile Updated 110303"
    assert target.version == 2
    assert target.telegram_id == 110303
    assert target.first_deposit_settled_at == NOW
    assert target.wallet_version == expected_wallet_version
    assert wallet_balance(target) == balance_before
    assert InvitationLink.objects.get(pk=link.pk).token == (
        "keep-invitation-token-110303"
    )
    assert Invitation.objects.get(pk=incoming.pk).inviter_id == inviter.pk
    assert Invitation.objects.get(pk=incoming.pk).invited_id == target.pk
    assert Invitation.objects.get(pk=outgoing.pk).inviter_id == target.pk
    assert Invitation.objects.get(pk=outgoing.pk).invited_id == invited.pk
    stored_reward = Reward.objects.get(pk=reward.pk)
    assert stored_reward.inviter_id == target.pk
    assert stored_reward.order_id == order.pk
    assert stored_reward.grant_id == reward_grant.pk
    assert stored_reward.credits == 100
    order.refresh_from_db()
    assert order.customer_id == invited.pk
    action = ManagerAction.objects.get(
        correlation_key="customer-profile-forged-110303"
    )
    assert action.operation == "update_customer_profile"
    assert action.target_id == str(target.pk)
    assert "999110303" not in str(action.before)
    assert "999110303" not in str(action.after)
