from django.contrib import admin
from unfold.admin import ModelAdmin

from outbox.models import OutboxWork


@admin.register(OutboxWork)
class OutboxWorkAdmin(ModelAdmin):
    list_display = (
        "effect_key",
        "work_type",
        "status",
        "target",
        "target_version",
        "attempt_count",
        "failure_reason",
        "next_retry_at",
    )
    list_filter = ("work_type", "status")
    search_fields = ("effect_key",)
    readonly_fields = tuple(field.name for field in OutboxWork._meta.fields)

    @admin.display(description="Target")
    def target(self, obj):
        payload = obj.payload if isinstance(obj.payload, dict) else {}
        return (
            payload.get("order_reference")
            or payload.get("reference")
            or "-"
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
