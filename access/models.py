from django.conf import settings
from django.db import models

DEFAULT_SYNTHETIC_DATA_TERMS = (
    "با پذیرش این شرایط، شما موافقت می‌کنید که در صورت نبود یافته‌ها و "
    "داده‌های واقعی، برای مطالعهٔ شما از داده‌های سنتتیک (شبیه‌سازی‌شده) "
    "استفاده شود. مدیر پیش از تحویل، اسناد را به‌صورت دستی برچسب‌گذاری "
    "می‌کند و فایل‌ها بدون تغییر به شما تحویل داده می‌شوند."
)


class Customer(models.Model):
    telegram_id = models.BigIntegerField(unique=True)
    display_name = models.CharField(max_length=255, blank=True)
    version = models.PositiveIntegerField(default=1, db_default=1)
    created_at = models.DateTimeField(auto_now_add=True)
    wallet_version = models.PositiveIntegerField(default=0)
    first_deposit_settled_at = models.DateTimeField(null=True, blank=True)


class Configuration(models.Model):
    terms = models.TextField(blank=True)
    support_telegram = models.CharField(max_length=255, blank=True)
    support_email = models.EmailField(blank=True)
    synthetic_data_terms = models.TextField(
        default=DEFAULT_SYNTHETIC_DATA_TERMS
    )
    synthetic_data_terms_version = models.PositiveIntegerField(default=1)
    optional_notifications_enabled = models.BooleanField(default=True)
    version = models.PositiveIntegerField(default=1, db_default=1)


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


class DeploymentHeartbeat(models.Model):
    component = models.CharField(max_length=32, unique=True)
    last_success_at = models.DateTimeField()
    detail = models.JSONField(default=dict, blank=True)


class OperationalSample(models.Model):
    kind = models.CharField(max_length=64)
    value = models.FloatField()
    recorded_at = models.DateTimeField(db_index=True)


class ManagerSecondFactor(models.Model):
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="manager_second_factor",
    )
    secret = models.CharField(max_length=64)
    failed_attempts = models.PositiveIntegerField(default=0)
    locked_until = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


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
