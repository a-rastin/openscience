from django.db import models
from django.db.models.functions import Now
from django.utils import timezone


class Order(models.Model):
    customer = models.ForeignKey("access.Customer", on_delete=models.CASCADE)
    reference = models.CharField(max_length=255, unique=True)
    title = models.CharField(max_length=255)
    researcher_name = models.CharField(max_length=255, blank=True)
    state = models.CharField(max_length=32, default="intake", db_default="intake")
    offering = models.CharField(
        max_length=32,
        default="thesis_proposal",
        db_default="thesis_proposal",
    )
    degree = models.ForeignKey(
        "catalog.Degree",
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="orders",
    )
    intake_completed = models.BooleanField(default=False, db_default=False)
    version = models.PositiveIntegerField(default=1, db_default=1)
    accepted_at = models.DateTimeField(null=True, blank=True)
    due_at = models.DateTimeField(null=True, blank=True)
    revision_confirmed_at = models.DateTimeField(null=True, blank=True)
    revision_due_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        indexes = [
            models.Index(fields=["customer", "created_at"]),
        ]


class FileReference(models.Model):
    order = models.ForeignKey(Order, on_delete=models.CASCADE)
    reference = models.CharField(max_length=255, unique=True)
