import secrets

from django.conf import settings
from django.db import connection, transaction
from django.db.models import Sum
from django.utils import timezone

from access.models import Customer
from referrals.models import Invitation, InvitationLink, Reward
from wallet.services import grant_credit

REFERRAL_REWARD_CREDITS = 100

# PostgreSQL advisory lock namespace 7 is reserved for invitation graph
# mutations; key 1 serializes all invitation edge creation.
INVITATION_GRAPH_LOCK_NAMESPACE = 7
INVITATION_GRAPH_LOCK_KEY = 1


def invitation_link(customer):
    link, _ = InvitationLink.objects.get_or_create(
        customer=customer, defaults={"token": secrets.token_urlsafe(16)}
    )
    return link


def personal_invitations(customer):
    link = invitation_link(customer)
    url = f"https://t.me/{settings.TELEGRAM_BOT_USERNAME}?start={link.token}"
    return {
        "view": "invitations",
        "message": f"لینک دعوت شما:\n{url}",
        "link": url,
    }


def statistics(customer):
    invited_count = Invitation.objects.filter(inviter=customer).count()
    rewards = (
        Reward.objects.filter(inviter=customer).aggregate(total=Sum("credits"))["total"]
        or 0
    )
    return {
        "view": "statistics",
        "message": (
            f"آمار دعوت‌های شما:\n"
            f"تعداد مشتریان دعوت‌شده: {invited_count}\n"
            f"پاداش دعوت: {rewards} استار"
        ),
        "invited_customer_count": invited_count,
        "rewards": rewards,
    }


def customer_referral_history(customer):
    incoming = (
        Invitation.objects.select_related("inviter")
        .filter(invited=customer)
        .first()
    )
    invited_customers = [
        invitation.invited
        for invitation in Invitation.objects.select_related("invited")
        .filter(inviter=customer)
        .order_by("created_at", "id")
    ]
    rewards = list(
        Reward.objects.select_related("order", "grant")
        .filter(inviter=customer)
        .order_by("-created_at", "-id")
    )
    return {
        "inviter": incoming.inviter if incoming is not None else None,
        "invited_customers": invited_customers,
        "rewards": rewards,
    }


def close_invitation_eligibility(customer, at=None):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        if locked.first_deposit_settled_at is None:
            locked.first_deposit_settled_at = at or timezone.now()
            locked.save(update_fields=["first_deposit_settled_at"])
        return locked.first_deposit_settled_at


def record_final_payment_reward(order, obligation):
    invitation = (
        Invitation.objects.select_related("inviter")
        .filter(invited_id=order.customer_id)
        .first()
    )
    if invitation is None:
        return None
    existing = Reward.objects.filter(order=order).first()
    if existing is not None:
        return existing
    grant = grant_credit(
        invitation.inviter,
        REFERRAL_REWARD_CREDITS,
        source_reference=f"referral-reward:{order.reference}",
        offering_scope=[],
    )
    return Reward.objects.create(
        inviter=invitation.inviter,
        order=order,
        obligation=obligation,
        grant=grant,
        credits=REFERRAL_REWARD_CREDITS,
    )


def _closes_invitation_cycle(inviter_id, invited_id):
    if inviter_id == invited_id:
        return True
    with connection.cursor() as cursor:
        cursor.execute(
            """
            WITH RECURSIVE ancestors(customer_id) AS (
                SELECT inviter_id
                FROM referrals_invitation
                WHERE invited_id = %s
                UNION
                SELECT invitation.inviter_id
                FROM referrals_invitation invitation
                JOIN ancestors
                  ON invitation.invited_id = ancestors.customer_id
            )
            SELECT 1
            FROM ancestors
            WHERE customer_id = %s
            LIMIT 1
            """,
            [inviter_id, invited_id],
        )
        return cursor.fetchone() is not None


def attribute_invitation(token, invited_customer):
    with transaction.atomic():
        existing = Invitation.objects.filter(
            invited_id=invited_customer.pk
        ).first()
        if existing is not None:
            return existing
        if connection.vendor == "postgresql":
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT pg_advisory_xact_lock(%s, %s)",
                    [INVITATION_GRAPH_LOCK_NAMESPACE, INVITATION_GRAPH_LOCK_KEY],
                )
        link = InvitationLink.objects.filter(token=token).first()
        if link is None or link.customer_id == invited_customer.pk:
            return None
        participant_ids = sorted({link.customer_id, invited_customer.pk})
        locked = {
            customer.pk: customer
            for customer in Customer.objects.select_for_update()
            .filter(pk__in=participant_ids)
            .order_by("pk")
        }
        invited = locked.get(invited_customer.pk)
        if invited is None or invited.first_deposit_settled_at is not None:
            return None
        if _closes_invitation_cycle(link.customer_id, invited.pk):
            return None
        invitation, _ = Invitation.objects.get_or_create(
            invited=invited, defaults={"inviter_id": link.customer_id}
        )
        return invitation
