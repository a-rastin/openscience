from django.conf import settings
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
            models.Index(fields=["state", "due_at"], name="orders_state_due_idx"),
        ]


DELIVERY_ARCHIVE_PURPOSES = ("archive", "delivery", "delivery_archive")


class FileReference(models.Model):
    order = models.ForeignKey(Order, on_delete=models.CASCADE)
    reference = models.CharField(max_length=255, unique=True)
    purpose = models.CharField(max_length=64, default="", db_default="")
    available = models.BooleanField(default=True, db_default=True)
    storage_path = models.CharField(
        max_length=1024, blank=True, default="", db_default=""
    )
    checksum = models.CharField(max_length=64, blank=True, default="", db_default="")
    size = models.PositiveIntegerField(null=True, blank=True)
    version = models.PositiveIntegerField(default=1, db_default=1)
    revision = models.ForeignKey(
        "revisions.Revision",
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="documents",
    )


class DeliverySend(models.Model):
    order = models.ForeignKey(
        Order, on_delete=models.CASCADE, related_name="delivery_sends"
    )
    file_reference = models.ForeignKey(
        FileReference, on_delete=models.CASCADE, related_name="delivery_sends"
    )
    work = models.ForeignKey(
        "outbox.OutboxWork",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="delivery_sends",
    )
    version = models.PositiveIntegerField()
    recipient_telegram_id = models.BigIntegerField()
    message_id = models.BigIntegerField()
    sent_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)


class DeliveryAttempt(models.Model):
    KINDS = (
        ("initial", "Initial"),
        ("resend", "Controlled resend"),
        ("redelivery", "Redelivery"),
    )
    STATUSES = (
        ("in_flight", "In flight"),
        ("uncertain", "Uncertain"),
        ("confirmed", "Confirmed"),
        ("failed", "Failed"),
    )

    order = models.ForeignKey(
        Order, on_delete=models.CASCADE, related_name="delivery_attempts"
    )
    file_reference = models.ForeignKey(
        FileReference,
        on_delete=models.CASCADE,
        related_name="delivery_attempts",
    )
    work = models.ForeignKey(
        "outbox.OutboxWork",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="delivery_attempts",
    )
    source_attempt = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="resend_attempts",
    )
    kind = models.CharField(max_length=16, choices=KINDS, default="initial")
    version = models.PositiveIntegerField()
    recipient_telegram_id = models.BigIntegerField()
    status = models.CharField(
        max_length=16, choices=STATUSES, default="in_flight"
    )
    message_id = models.BigIntegerField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    failure_reason = models.CharField(
        max_length=64, blank=True, default="", db_default=""
    )
    outcome = models.JSONField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)


class DocumentDeletion(models.Model):
    file_reference = models.OneToOneField(
        FileReference,
        on_delete=models.PROTECT,
        related_name="deletion",
    )
    deleted_at = models.DateTimeField()
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="document_deletions",
    )
    reason = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)


class DeletionCleanupTask(models.Model):
    TARGET_TYPES = (
        ("private_bytes", "Private bytes"),
        ("channel_copy", "Channel copy"),
    )
    STATUSES = (
        ("pending", "Pending"),
        ("unresolved", "Unresolved"),
        ("completed", "Completed"),
    )

    deletion = models.ForeignKey(
        DocumentDeletion,
        on_delete=models.CASCADE,
        related_name="cleanup_tasks",
    )
    key = models.CharField(max_length=255)
    target_type = models.CharField(max_length=32, choices=TARGET_TYPES)
    channel_id = models.CharField(
        max_length=255, blank=True, default="", db_default=""
    )
    message_id = models.BigIntegerField(null=True, blank=True)
    status = models.CharField(
        max_length=16, choices=STATUSES, default="pending"
    )
    attempts = models.PositiveIntegerField(default=0)
    failure_reason = models.CharField(
        max_length=64, blank=True, default="", db_default=""
    )
    evidence = models.JSONField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["deletion", "key"],
                name="unique_deletion_cleanup_target",
            ),
        ]


class RetentionReview(models.Model):
    period_start = models.DateTimeField()
    period_end = models.DateTimeField()
    reviewed_at = models.DateTimeField()
    items = models.JSONField(default=list)
    created_at = models.DateTimeField(auto_now_add=True)


class DocumentMirror(models.Model):
    file_reference = models.OneToOneField(
        FileReference,
        on_delete=models.CASCADE,
        related_name="mirror",
    )
    work = models.OneToOneField(
        "outbox.OutboxWork",
        on_delete=models.PROTECT,
        related_name="document_mirror",
    )
    channel_id = models.CharField(
        max_length=255, blank=True, default="", db_default=""
    )
    message_id = models.BigIntegerField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class IntakeDraft(models.Model):
    customer = models.ForeignKey("access.Customer", on_delete=models.CASCADE)
    order = models.OneToOneField(
        Order, on_delete=models.PROTECT, related_name="intake_draft"
    )
    reference = models.CharField(max_length=255, unique=True)
    offering = models.CharField(max_length=32)
    current_step = models.CharField(max_length=64)
    version = models.PositiveIntegerField(default=1, db_default=1)
    status = models.CharField(
        max_length=16, default="active", db_default="active"
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    discarded_at = models.DateTimeField(null=True, blank=True)
    discount_redemption = models.JSONField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["customer"],
                condition=models.Q(status="active"),
                name="one_active_intake_draft_per_customer",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    status__in=["active", "discarded", "completed"]
                ),
                name="intake_draft_status_valid",
            ),
        ]


class IntakeDiscountAttempt(models.Model):
    draft = models.ForeignKey(IntakeDraft, on_delete=models.CASCADE)
    code = models.CharField(max_length=255)
    idempotency_key = models.CharField(max_length=255, unique=True)
    outcome = models.JSONField()


class IntakeAnswer(models.Model):
    draft = models.ForeignKey(
        IntakeDraft, on_delete=models.CASCADE, related_name="answers"
    )
    field = models.CharField(max_length=64)
    value = models.JSONField()

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["draft", "field"],
                name="unique_intake_answer_per_draft_field",
            ),
        ]


class TitleEditPrompt(models.Model):
    customer = models.OneToOneField(
        "access.Customer",
        on_delete=models.CASCADE,
        related_name="title_edit_prompt",
    )
    order = models.ForeignKey(Order, on_delete=models.CASCADE)
    version = models.PositiveIntegerField()
    created_at = models.DateTimeField(auto_now_add=True)


class SyntheticDataConsent(models.Model):
    order = models.OneToOneField(
        Order,
        on_delete=models.PROTECT,
        related_name="synthetic_data_consent",
    )
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="synthetic_data_consents",
    )
    wording = models.TextField()
    wording_version = models.PositiveIntegerField()
    accepted_at = models.DateTimeField(default=timezone.now)
