from django.db import models
from django.db.models.functions import Now
from django.utils import timezone

OPEN_REVISION_STATUSES = ("awaiting_fee", "awaiting_confirmation", "confirmed")


class Revision(models.Model):
    ELIGIBILITY_CHOICES = (("free", "Free"), ("paid", "Paid"))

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
    version = models.PositiveIntegerField(default=1, db_default=1)
    submitted_at = models.DateTimeField(null=True, blank=True)
    confirmed_at = models.DateTimeField(null=True, blank=True)
    due_at = models.DateTimeField(null=True, blank=True)
    eligibility = models.CharField(
        max_length=16,
        choices=ELIGIBILITY_CHOICES,
        default="paid",
        db_default="paid",
    )
    request_text = models.TextField(blank=True, default="", db_default="")
    document_reference = models.CharField(
        max_length=255, blank=True, default="", db_default=""
    )
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        indexes = [
            models.Index(
                fields=["status", "due_at"], name="revisions_status_due_idx"
            ),
        ]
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
            models.CheckConstraint(
                condition=models.Q(eligibility__in=["free", "paid"]),
                name="revision_eligibility_valid",
            ),
            models.UniqueConstraint(
                fields=["order"],
                condition=models.Q(eligibility="free") | models.Q(fee=0),
                name="one_free_revision_per_order",
            ),
            models.UniqueConstraint(
                fields=["order"],
                condition=models.Q(
                    status__in=["awaiting_fee", "awaiting_confirmation", "confirmed"]
                ),
                name="one_open_revision_per_order",
            ),
        ]


class RevisionVersion(models.Model):
    revision = models.ForeignKey(
        Revision,
        on_delete=models.CASCADE,
        related_name="versions",
    )
    version = models.PositiveIntegerField()
    request_text = models.TextField(blank=True, default="", db_default="")
    document_reference = models.CharField(
        max_length=255, blank=True, default="", db_default=""
    )
    submitted_at = models.DateTimeField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["revision", "version"],
                name="unique_revision_version",
            ),
            models.CheckConstraint(
                condition=models.Q(version__gte=1),
                name="revision_version_positive",
            ),
        ]


class RevisionPrompt(models.Model):
    customer = models.OneToOneField(
        "access.Customer",
        on_delete=models.CASCADE,
        related_name="revision_prompt",
    )
    order = models.ForeignKey(
        "orders.Order",
        on_delete=models.CASCADE,
        related_name="revision_prompts",
    )
    revision = models.ForeignKey(
        Revision,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="prompts",
    )
    version = models.PositiveIntegerField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
