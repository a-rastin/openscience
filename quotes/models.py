from django.db import models
from django.db.models.functions import Now
from django.utils import timezone


class PriceOffer(models.Model):
    order = models.ForeignKey(
        "orders.Order", on_delete=models.CASCADE, related_name="price_offers"
    )
    reference = models.CharField(max_length=255, unique=True)
    standard_total = models.PositiveIntegerField()
    standard_days = models.PositiveIntegerField()
    rush_total = models.PositiveIntegerField()
    rush_days = models.PositiveIntegerField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())


class Quote(models.Model):
    order = models.OneToOneField(
        "orders.Order", on_delete=models.PROTECT, related_name="quote"
    )
    option = models.CharField(max_length=16)
    total = models.PositiveIntegerField()
    duration = models.PositiveIntegerField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(option__in=["standard", "rush"]),
                name="quote_option_valid",
            ),
            models.CheckConstraint(
                condition=models.Q(total__gt=0),
                name="quote_total_positive",
            ),
            models.CheckConstraint(
                condition=models.Q(duration__gt=0),
                name="quote_duration_positive",
            ),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValueError("Quote is immutable")
        return super().save(*args, **kwargs)
