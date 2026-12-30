from django.db import models
from django.db.models.functions import Now
from django.utils import timezone


class PaymentObligation(models.Model):
    quote = models.ForeignKey(
        "quotes.Quote", on_delete=models.PROTECT, related_name="obligations"
    )
    kind = models.CharField(max_length=32)
    amount = models.PositiveIntegerField()
    status = models.CharField(
        max_length=32, default="unpaid", db_default="unpaid"
    )
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["quote", "kind"],
                name="unique_obligation_per_quote_kind",
            ),
            models.CheckConstraint(
                condition=models.Q(kind__in=["deposit", "final_payment"]),
                name="payment_obligation_kind_valid",
            ),
            models.CheckConstraint(
                condition=models.Q(amount__gt=0),
                name="payment_obligation_amount_positive",
            ),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            existing = (
                type(self)
                .objects.filter(pk=self.pk)
                .values("quote_id", "kind", "amount")
                .first()
            )
            if existing is not None and (
                existing["quote_id"] != self.quote_id
                or existing["kind"] != self.kind
                or existing["amount"] != self.amount
            ):
                raise ValueError("Payment obligation terms are immutable")
        return super().save(*args, **kwargs)


class PaymentAttempt(models.Model):
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="payment_attempts",
    )
    purpose = models.CharField(max_length=32)
    obligation = models.ForeignKey(
        PaymentObligation,
        on_delete=models.PROTECT,
        related_name="attempts",
        null=True,
        blank=True,
    )
    revision = models.ForeignKey(
        "revisions.Revision",
        on_delete=models.PROTECT,
        related_name="payment_attempts",
        null=True,
        blank=True,
    )
    reference = models.CharField(max_length=255, unique=True)
    invoice_payload = models.CharField(
        max_length=255, unique=True, null=True, blank=True
    )
    amount_due = models.PositiveIntegerField()
    credit_applied = models.PositiveIntegerField(default=0)
    external_amount = models.PositiveIntegerField(default=0)
    currency = models.CharField(max_length=8, default="XTR")
    status = models.CharField(max_length=16, default="active")
    approved_at = models.DateTimeField(null=True, blank=True)
    approval_identity = models.CharField(max_length=255, blank=True, default="")
    approval_evidence = models.JSONField(null=True, blank=True)
    approval_delivery = models.CharField(
        max_length=16, default="", blank=True
    )
    release_document_reference = models.CharField(
        max_length=255, default="", blank=True
    )
    release_version = models.PositiveIntegerField(null=True, blank=True)
    expires_at = models.DateTimeField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["customer"],
                condition=models.Q(status__in=["active", "pending"]),
                name="one_active_payment_attempt_per_customer",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    purpose__in=[
                        "deposit",
                        "final_payment",
                        "top_up",
                        "revision_fee",
                    ]
                ),
                name="payment_attempt_purpose_valid",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    status__in=[
                        "active",
                        "pending",
                        "cancelled",
                        "expired",
                        "settled",
                    ]
                ),
                name="payment_attempt_status_valid",
            ),
            models.CheckConstraint(
                condition=models.Q(amount_due__gt=0),
                name="payment_attempt_amount_due_positive",
            ),
            models.CheckConstraint(
                condition=models.Q(credit_applied__lte=models.F("amount_due")),
                name="payment_attempt_credit_within_amount_due",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    approval_delivery__in=[
                        "",
                        "pending",
                        "delivered",
                        "unknown",
                    ]
                ),
                name="payment_attempt_approval_delivery_valid",
            ),
        ]


class PaymentReceipt(models.Model):
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="payment_receipts",
    )
    obligation = models.ForeignKey(
        PaymentObligation,
        on_delete=models.PROTECT,
        related_name="receipts",
        null=True,
        blank=True,
    )
    attempt = models.OneToOneField(
        PaymentAttempt,
        on_delete=models.PROTECT,
        related_name="receipt",
    )
    purpose = models.CharField(max_length=32)
    currency = models.CharField(max_length=8, default="XTR")
    amount = models.PositiveIntegerField()
    credit_applied = models.PositiveIntegerField(default=0)
    invoice_payload = models.CharField(max_length=255)
    telegram_payment_charge_id = models.CharField(max_length=255, unique=True)
    provider_payment_charge_id = models.CharField(
        max_length=255, blank=True, default=""
    )
    evidence = models.JSONField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(amount__gt=0),
                name="payment_receipt_amount_positive",
            ),
            models.UniqueConstraint(
                fields=["obligation"],
                condition=models.Q(obligation__isnull=False),
                name="one_payment_receipt_per_obligation",
            ),
        ]


class PaymentReconciliationCase(models.Model):
    KINDS = (
        ("attempt_uncertain", "Attempt uncertain"),
        ("unmatched_payment", "Unmatched payment"),
        ("conflicting_payment", "Conflicting payment"),
    )
    STATUSES = (
        ("pending", "Pending"),
        ("resolved", "Resolved"),
    )

    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="payment_reconciliation_cases",
    )
    attempt = models.ForeignKey(
        PaymentAttempt,
        on_delete=models.PROTECT,
        related_name="reconciliation_cases",
        null=True,
        blank=True,
    )
    obligation = models.ForeignKey(
        PaymentObligation,
        on_delete=models.PROTECT,
        related_name="reconciliation_cases",
        null=True,
        blank=True,
    )
    receipt = models.ForeignKey(
        PaymentReceipt,
        on_delete=models.PROTECT,
        related_name="reconciliation_cases",
        null=True,
        blank=True,
    )
    event = models.ForeignKey(
        "PaymentEvent",
        on_delete=models.PROTECT,
        related_name="reconciliation_cases",
        null=True,
        blank=True,
    )
    kind = models.CharField(max_length=32)
    reason = models.CharField(max_length=64)
    status = models.CharField(max_length=16, default="pending")
    purpose = models.CharField(max_length=32, blank=True, default="")
    amount = models.BigIntegerField(null=True, blank=True)
    currency = models.CharField(max_length=8, blank=True, default="")
    invoice_payload = models.CharField(max_length=255, blank=True, default="")
    telegram_payment_charge_id = models.CharField(
        max_length=255, blank=True, default=""
    )
    evidence = models.JSONField(default=dict, blank=True)
    evidence_fingerprint = models.CharField(max_length=64, unique=True)
    created_at = models.DateTimeField(auto_now_add=True)
    resolved_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(
                    kind__in=[
                        "attempt_uncertain",
                        "unmatched_payment",
                        "conflicting_payment",
                    ]
                ),
                name="payment_reconciliation_case_kind_valid",
            ),
            models.CheckConstraint(
                condition=models.Q(status__in=["pending", "resolved"]),
                name="payment_reconciliation_case_status_valid",
            ),
        ]

    def references(self):
        refs = [f"case:{self.pk}"]
        if self.event_id is not None:
            refs.append(f"event:{self.event_id}")
        if self.receipt_id is not None:
            refs.append(f"receipt:{self.receipt_id}")
        if self.attempt_id is not None:
            refs.append(f"attempt:{self.attempt.reference}")
            approval = (
                self.attempt.approval_evidence
                if isinstance(self.attempt.approval_evidence, dict)
                else {}
            )
            query_id = approval.get("query_id")
            if isinstance(query_id, str) and query_id:
                refs.append(f"approval:{query_id}")
        if self.telegram_payment_charge_id:
            refs.append(f"charge:{self.telegram_payment_charge_id}")
        evidence = self.evidence if isinstance(self.evidence, dict) else {}
        reference = evidence.get("reference")
        if isinstance(reference, str) and reference:
            refs.append(f"evidence:{reference}")
        return ", ".join(refs)


class PaymentEvent(models.Model):
    customer = models.ForeignKey("access.Customer", on_delete=models.CASCADE)
    kind = models.CharField(max_length=32)
    currency = models.CharField(max_length=16, blank=True, default="")
    total_amount = models.BigIntegerField(null=True, blank=True)
    invoice_payload = models.TextField(blank=True, default="")
    telegram_payment_charge_id = models.CharField(
        max_length=255, blank=True, default=""
    )
    provider_payment_charge_id = models.CharField(
        max_length=255, blank=True, default=""
    )
    refund_id = models.CharField(max_length=255, blank=True, default="")
    payload = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["kind", "telegram_payment_charge_id"],
                condition=~models.Q(telegram_payment_charge_id=""),
                name="unique_payment_event_charge_id",
            ),
        ]
