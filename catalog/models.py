from django.db import models
from django.db.models import F, Q

MAX_RATE_TOTAL_STARS = 10_000


class Degree(models.Model):
    key = models.CharField(max_length=64, unique=True)
    title = models.CharField(max_length=255)
    position = models.PositiveSmallIntegerField(default=0)

    class Meta:
        ordering = ["position", "id"]

    def __str__(self):
        return self.title


class Offering(models.Model):
    key = models.CharField(max_length=64, unique=True)
    title = models.CharField(max_length=255)
    position = models.PositiveSmallIntegerField(default=0)

    class Meta:
        ordering = ["position", "id"]

    def __str__(self):
        return self.title


class Rate(models.Model):
    offering = models.ForeignKey(
        Offering, on_delete=models.PROTECT, related_name="rates"
    )
    degree = models.ForeignKey(
        Degree,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="rates",
    )
    base_price = models.PositiveIntegerField()
    rush_surcharge = models.PositiveIntegerField()
    standard_days = models.PositiveIntegerField()
    rush_days = models.PositiveIntegerField()
    version = models.PositiveIntegerField(default=1)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(base_price__gte=2),
                name="catalog_rate_base_price_at_least_two",
            ),
            models.CheckConstraint(
                condition=Q(rush_surcharge__gt=0),
                name="catalog_rate_rush_surcharge_positive",
            ),
            models.CheckConstraint(
                condition=Q(standard_days__gt=0),
                name="catalog_rate_standard_days_positive",
            ),
            models.CheckConstraint(
                condition=Q(rush_days__gt=0),
                name="catalog_rate_rush_days_positive",
            ),
            models.CheckConstraint(
                condition=Q(rush_days__lt=F("standard_days")),
                name="catalog_rate_rush_shorter_than_standard",
            ),
            models.CheckConstraint(
                condition=Q(
                    base_price__lte=MAX_RATE_TOTAL_STARS - F("rush_surcharge")
                ),
                name="catalog_rate_rush_total_within_telegram_stars_limit",
            ),
            models.UniqueConstraint(
                fields=["offering", "degree"],
                name="unique_current_rate_per_offering_degree",
            ),
            models.UniqueConstraint(
                fields=["offering"],
                condition=Q(degree__isnull=True),
                name="unique_current_rate_per_offering_without_degree",
            ),
        ]
