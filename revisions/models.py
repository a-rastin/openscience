from django.db import models
from django.db.models.functions import Now
from django.utils import timezone


class Revision(models.Model):
    order = models.ForeignKey(
        "orders.Order",
        on_delete=models.PROTECT,
        related_name="revisions",
    )
    reference = models.CharField(max_length=255, unique=True)
    fee = models.PositiveIntegerField(default=0, db_default=0)
    status = models.CharField(
        max_length=32, default="awaiting_fee", db_default="awaiting_fee"
    )
    fee_settled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(
                    status__in=[
                        "awaiting_fee",
                        "awaiting_confirmation",
                        "confirmed",
                        "delivered",
                    ]
                ),
                name="revision_status_valid",
            ),
        ]
