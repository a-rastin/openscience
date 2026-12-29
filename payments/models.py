from django.db import models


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
