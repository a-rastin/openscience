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
