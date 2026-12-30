from django.contrib import admin
from unfold.admin import ModelAdmin

from wallet.models import WalletAllocation, WalletGrant, WalletLedgerEntry


class ReadOnlyWalletAdmin(ModelAdmin):
    def get_readonly_fields(self, request, obj=None):
        return tuple(field.name for field in self.model._meta.fields)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(WalletGrant)
class WalletGrantAdmin(ReadOnlyWalletAdmin):
    list_display = (
        "customer",
        "source_reference",
        "amount",
        "offering_scope",
        "created_at",
    )
    search_fields = ("source_reference", "customer__telegram_id")


@admin.register(WalletLedgerEntry)
class WalletLedgerEntryAdmin(ReadOnlyWalletAdmin):
    list_display = ("customer", "grant", "amount", "created_at")
    search_fields = ("grant__source_reference", "customer__telegram_id")


@admin.register(WalletAllocation)
class WalletAllocationAdmin(ReadOnlyWalletAdmin):
    list_display = (
        "grant",
        "attempt_reference",
        "amount",
        "status",
        "created_at",
    )
    search_fields = ("attempt_reference", "grant__source_reference")
