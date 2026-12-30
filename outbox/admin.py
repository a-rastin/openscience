from django.contrib import admin
from unfold.admin import ModelAdmin

from outbox.models import OutboxWork, RefundPortion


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
        "unresolved_portions",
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

    @admin.display(description="Unresolved portions")
    def unresolved_portions(self, obj):
        return ", ".join(
            f"{portion.portion_key}:{portion.status}"
            for portion in obj.refund_portions.exclude(status="completed")
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(RefundPortion)
class RefundPortionAdmin(ModelAdmin):
    list_display = ("portion_key", "status", "work")
    list_filter = ("status",)
    search_fields = ("portion_key",)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
