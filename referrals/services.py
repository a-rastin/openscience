import secrets

from django.conf import settings
from django.db.models import Sum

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


def attribute_invitation(token, invited_customer):
    link = InvitationLink.objects.filter(token=token).first()
    if link is None or link.customer_id == invited_customer.id:
        return
    Invitation.objects.get_or_create(
        invited=invited_customer, defaults={"inviter": link.customer}
    )
