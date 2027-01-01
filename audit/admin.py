import json

from django.contrib import admin
from unfold.admin import ModelAdmin

from audit.models import ManagerAction
from audit.redaction import redact_value


@admin.register(ManagerAction)
class ManagerActionAdmin(ModelAdmin):
    actions = None
    list_display = (
        "manager",
        "target_type",
        "target_id",
        "operation",
        "correlation_key",
        "reason",
        "created_at",
        "before_values",
        "after_values",
    )
    search_fields = ("correlation_key", "target_id", "manager__username")
    readonly_fields = tuple(field.name for field in ManagerAction._meta.fields)

    @admin.display(description="Before")
    def before_values(self, obj):
        return json.dumps(
            redact_value(obj.before), ensure_ascii=False, sort_keys=True
        )

    @admin.display(description="After")
    def after_values(self, obj):
        return json.dumps(
            redact_value(obj.after), ensure_ascii=False, sort_keys=True
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
