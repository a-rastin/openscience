from django.conf import settings
from django.db import models

from audit.redaction import redact_audit_details, redact_reason


class ImmutableManagerActionQuerySet(models.QuerySet):
    def update(self, *args, **kwargs):
        raise ValueError("Manager audit records are immutable")

    def delete(self, *args, **kwargs):
        raise ValueError("Manager audit records are immutable")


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

    objects = ImmutableManagerActionQuerySet.as_manager()

    class Meta:
        ordering = ["-created_at", "-id"]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValueError("Manager audit records are immutable")
        self.before, self.after = redact_audit_details(
            self.before, self.after
        )
        self.reason = redact_reason(self.reason or "")
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValueError("Manager audit records are immutable")
