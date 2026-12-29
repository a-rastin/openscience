from django.db import models


class InvitationLink(models.Model):
    customer = models.OneToOneField("access.Customer", on_delete=models.CASCADE)
    token = models.CharField(max_length=64, unique=True)
    created_at = models.DateTimeField(auto_now_add=True)


class Invitation(models.Model):
    inviter = models.ForeignKey(
        "access.Customer", on_delete=models.CASCADE, related_name="sent_invitations"
    )
    invited = models.OneToOneField(
        "access.Customer", on_delete=models.CASCADE, related_name="received_invitation"
    )
    created_at = models.DateTimeField(auto_now_add=True)


class Reward(models.Model):
    inviter = models.ForeignKey(
        "access.Customer", on_delete=models.CASCADE, related_name="referral_rewards"
    )
    order = models.OneToOneField("orders.Order", on_delete=models.CASCADE)
    credits = models.IntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(credits__gt=0), name="referral_reward_credits_positive"
            )
        ]
