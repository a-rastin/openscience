from django.contrib import admin
from unfold.admin import ModelAdmin

from payments.models import (
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
    PaymentReconciliationCase,
)


@admin.register(PaymentObligation)
class PaymentObligationAdmin(ModelAdmin):
    actions = None
    list_display = (
        "id",
        "order_reference",
        "kind",
        "amount",
        "status",
        "created_at",
    )
    list_filter = ("kind", "status")
    search_fields = ("quote__order__reference",)

    @admin.display(description="Order")
    def order_reference(self, obj):
        return obj.quote.order.reference

    def get_queryset(self, request):
        return super().get_queryset(request).select_related("quote__order")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(PaymentReceipt)
class PaymentReceiptAdmin(ModelAdmin):
    actions = None
    list_display = (
        "id",
        "customer_identity",
        "obligation",
        "attempt",
        "purpose",
        "amount",
        "credit_applied",
        "currency",
        "invoice_payload",
        "telegram_payment_charge_id",
        "provider_payment_charge_id",
        "created_at",
    )
    list_filter = ("purpose", "currency")
    search_fields = (
        "customer__telegram_id",
        "telegram_payment_charge_id",
        "provider_payment_charge_id",
        "invoice_payload",
        "attempt__reference",
    )

    @admin.display(description="Customer")
    def customer_identity(self, obj):
        return f"{obj.customer.telegram_id} - {obj.customer.display_name}"

    def get_queryset(self, request):
        return (
            super()
            .get_queryset(request)
            .select_related("customer", "attempt", "obligation")
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(PaymentAttempt)
class PaymentAttemptAdmin(ModelAdmin):
    actions = None
    list_display = (
        "reference",
        "status",
        "customer_identity",
        "purpose",
        "amount_due",
        "credit_applied",
        "external_amount",
        "reason",
        "evidence_references",
        "approved_at",
        "created_at",
    )
    list_filter = ("status", "purpose")
    search_fields = (
        "reference",
        "invoice_payload",
        "customer__telegram_id",
        "customer__display_name",
    )

    @admin.display(description="Customer")
    def customer_identity(self, obj):
        return f"{obj.customer.telegram_id} - {obj.customer.display_name}"

    @admin.display(description="Reason")
    def reason(self, obj):
        cases = list(obj.reconciliation_cases.all())
        preferred = [
            case
            for case in cases
            if case.kind == "attempt_uncertain" and case.status == "pending"
        ]
        chosen = preferred[0] if preferred else None
        if chosen is None and obj.status == "pending":
            chosen = next(
                (case for case in cases if case.kind == "attempt_uncertain"),
                None,
            )
        return chosen.reason if chosen is not None else ""

    @admin.display(description="Evidence references")
    def evidence_references(self, obj):
        refs = []
        for case in obj.reconciliation_cases.all():
            for ref in case.references().split(", "):
                if ref and ref not in refs:
                    refs.append(ref)
        return ", ".join(refs)

    def get_queryset(self, request):
        return (
            super()
            .get_queryset(request)
            .select_related("customer")
            .prefetch_related("reconciliation_cases__attempt")
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(PaymentReconciliationCase)
class PaymentReconciliationCaseAdmin(ModelAdmin):
    actions = None
    list_display = (
        "id",
        "status",
        "kind",
        "reason",
        "customer_identity",
        "purpose",
        "amount",
        "currency",
        "invoice_payload",
        "telegram_payment_charge_id",
        "references_display",
        "created_at",
        "resolved_at",
    )
    list_filter = ("status", "kind", "reason")
    search_fields = (
        "customer__telegram_id",
        "customer__display_name",
        "attempt__reference",
        "invoice_payload",
        "telegram_payment_charge_id",
        "evidence_fingerprint",
    )

    @admin.display(description="Customer")
    def customer_identity(self, obj):
        return f"{obj.customer.telegram_id} - {obj.customer.display_name}"

    @admin.display(description="References")
    def references_display(self, obj):
        return obj.references()

    def get_queryset(self, request):
        return (
            super()
            .get_queryset(request)
            .select_related("customer", "attempt")
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
