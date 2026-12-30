from django.db import models


class Customer(models.Model):
    telegram_id = models.BigIntegerField(unique=True)
    display_name = models.CharField(max_length=255, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class Configuration(models.Model):
    terms = models.TextField(blank=True)
    support_telegram = models.CharField(max_length=255, blank=True)
    support_email = models.EmailField(blank=True)


class OrderHistoryCursor(models.Model):
    token = models.CharField(max_length=64, unique=True)
    customer = models.ForeignKey(Customer, on_delete=models.CASCADE)
    created_at = models.DateTimeField()
    order_id = models.BigIntegerField()


class UpdateInbox(models.Model):
    update_id = models.BigIntegerField(unique=True)
    customer = models.ForeignKey(Customer, on_delete=models.CASCADE)
    sender_id = models.BigIntegerField()
    payload = models.JSONField(default=dict)
    result = models.JSONField(null=True, blank=True)
    result_status = models.PositiveSmallIntegerField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [
            models.Index(fields=["customer", "update_id"]),
        ]


class MutationRetry(models.Model):
    customer = models.ForeignKey(Customer, on_delete=models.CASCADE)
    action = models.CharField(max_length=64)
    retry_key = models.CharField(max_length=255)
    input = models.JSONField(default=dict)
    result = models.JSONField()
    result_status = models.PositiveSmallIntegerField()
    pending_work_ids = models.JSONField(default=list)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["customer", "action", "retry_key"],
                name="unique_mutation_retry_key",
            ),
        ]
