from django.contrib import admin
from unfold.admin import ModelAdmin

from orders.models import SyntheticDataConsent


@admin.register(SyntheticDataConsent)
class SyntheticDataConsentAdmin(ModelAdmin):
    list_display = (
        "order_reference",
        "customer_identity",
        "wording_version",
        "accepted_at",
    )
    fields = (
        "order_reference",
        "customer_identity",
        "wording",
        "wording_version",
        "accepted_at",
    )
    readonly_fields = fields
    search_fields = ("order__reference", "customer__telegram_id", "wording")

    @admin.display(description="Order")
    def order_reference(self, obj):
        return obj.order.reference

    @admin.display(description="Customer")
    def customer_identity(self, obj):
        return f"{obj.customer.telegram_id} - {obj.customer.display_name}"

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
