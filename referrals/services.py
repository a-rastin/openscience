import secrets

from django.conf import settings
from django.db import transaction
from django.db.models import Sum
from django.utils import timezone

from access.models import Customer
from referrals.models import Invitation, InvitationLink, Reward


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
            f"پاداش دعوت: {rewards}"
        ),
        "invited_customer_count": invited_count,
        "rewards": rewards,
    }


def close_invitation_eligibility(customer, at=None):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        if locked.first_deposit_settled_at is None:
            locked.first_deposit_settled_at = at or timezone.now()
            locked.save(update_fields=["first_deposit_settled_at"])
        return locked.first_deposit_settled_at


def attribute_invitation(token, invited_customer):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(
            pk=invited_customer.pk
        )
        if locked.first_deposit_settled_at is not None:
            return None
        link = InvitationLink.objects.filter(token=token).first()
        if link is None or link.customer_id == locked.id:
            return None
        invitation, _ = Invitation.objects.get_or_create(
            invited=locked, defaults={"inviter_id": link.customer_id}
        )
        return invitation
