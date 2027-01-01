from django.db import models

from outbox import clock

RECOVERY_REFUND_HOLD = "recovery_refund_unresolved"


class OutboxWork(models.Model):
    WORK_TYPES = (
        ("notification", "Notification"),
        ("document_mirror", "Document mirror"),
        ("file_release", "File release"),
        ("refund", "Refund"),
    )
    STATUSES = (
        ("pending", "Pending"),
        ("waiting_for_membership", "Waiting for membership"),
        ("completed", "Completed"),
        ("uncertain", "Uncertain"),
        ("skipped", "Skipped"),
        ("exhausted", "Exhausted"),
    )

    work_type = models.CharField(max_length=32, choices=WORK_TYPES)
    status = models.CharField(
        max_length=32, choices=STATUSES, default="pending"
    )
    effect_key = models.CharField(max_length=255, unique=True)
    target_version = models.PositiveIntegerField()
    payload = models.JSONField(default=dict)
    attempt_count = models.PositiveIntegerField(default=0)
    verification_attempt_count = models.PositiveIntegerField(default=0)
    next_retry_at = models.DateTimeField(default=clock.now)
    lease_expires_at = models.DateTimeField(null=True, blank=True)
    claim_token = models.CharField(max_length=64, null=True, blank=True)
    failure_reason = models.CharField(max_length=64, blank=True, default="")
    outcome = models.JSONField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [
            models.Index(
                fields=["completed_at", "next_retry_at", "lease_expires_at"],
                name="outbox_due_work_idx",
            ),
        ]


class NotificationAttempt(models.Model):
    OUTCOMES = (
        ("succeeded", "Succeeded"),
        ("failed", "Failed"),
        ("skipped", "Skipped"),
        ("uncertain", "Uncertain"),
    )

    work = models.ForeignKey(
        OutboxWork,
        on_delete=models.CASCADE,
        related_name="notification_attempts",
    )
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.SET_NULL,
        related_name="notification_attempts",
        null=True,
        blank=True,
    )
    recipient_telegram_id = models.BigIntegerField()
    attempted_at = models.DateTimeField()
    outcome = models.CharField(max_length=16, choices=OUTCOMES)
    failure_reason = models.CharField(max_length=64, blank=True, default="")
    next_retry_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["attempted_at", "id"]
        indexes = [
            models.Index(
                fields=["work", "attempted_at"],
                name="notification_attempt_idx",
            ),
        ]


class NotificationPolicy(models.Model):
    message = models.TextField(default="")
    recipients = models.ManyToManyField(
        "access.Customer",
        blank=True,
        related_name="notification_policies",
    )
    scheduled_at = models.DateTimeField(null=True, blank=True)
    readiness_enabled = models.BooleanField(default=True)
    readiness_recipient = models.CharField(
        max_length=32, default="customer"
    )
    version = models.PositiveIntegerField(default=1, db_default=1)


class RefundPortion(models.Model):
    STATUSES = (
        ("pending", "Pending"),
        ("in_flight", "In flight"),
        ("completed", "Completed"),
        ("uncertain", "Uncertain"),
        ("failed", "Failed"),
    )

    work = models.ForeignKey(
        OutboxWork,
        on_delete=models.CASCADE,
        related_name="refund_portions",
    )
    portion_key = models.CharField(max_length=255)
    telegram_payment_charge_id = models.CharField(
        max_length=255, blank=True, default=""
    )
    amount = models.PositiveIntegerField(default=0, db_default=0)
    wallet_allocation = models.ForeignKey(
        "wallet.WalletAllocation",
        on_delete=models.PROTECT,
        related_name="refund_portions",
        null=True,
        blank=True,
    )
    payment_receipt = models.ForeignKey(
        "payments.PaymentReceipt",
        on_delete=models.PROTECT,
        related_name="refund_portions",
        null=True,
        blank=True,
    )
    status = models.CharField(
        max_length=32, choices=STATUSES, default="pending"
    )
    evidence = models.JSONField(null=True, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["work", "portion_key"],
                name="unique_refund_portion_per_work",
            ),
            models.UniqueConstraint(
                fields=["wallet_allocation"],
                condition=models.Q(wallet_allocation__isnull=False),
                name="unique_refund_portion_per_allocation",
            ),
            models.UniqueConstraint(
                fields=["payment_receipt"],
                condition=models.Q(payment_receipt__isnull=False),
                name="unique_refund_portion_per_receipt",
            ),
        ]
