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
