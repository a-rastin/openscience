from django.conf import settings
from django.db import models


class ManagerAction(models.Model):
    manager = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="manager_actions",
    )
    target_type = models.CharField(max_length=64)
    target_id = models.CharField(max_length=64)
    operation = models.CharField(max_length=64)
    correlation_key = models.CharField(max_length=64, unique=True)
    reason = models.TextField(blank=True, default="")
    before = models.JSONField(default=dict)
    after = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at", "-id"]
