from django.contrib import admin
from django.utils.html import format_html, format_html_join
from unfold.admin import ModelAdmin

from orders.models import IntakeAnswer, Order, SyntheticDataConsent
from payments.models import PaymentAttempt


@admin.register(Order)
class OrderReviewAdmin(ModelAdmin):
    list_display = ("reference", "title", "customer", "offering", "version")
    fields = (
        *list_display, "researcher_name", "degree", "intake_answers",
        "selected_quote", "deposit_funding",
    )
    readonly_fields = fields
    search_fields = ("reference", "title")
    list_select_related = ("customer",)

    def get_queryset(self, request):
        return super().get_queryset(request).filter(state="awaiting_review")

    @admin.display(description="Intake answers")
    def intake_answers(self, obj):
        answers = (
            IntakeAnswer.objects.filter(draft__order=obj)
            .exclude(field="title")
            .order_by("id")
            .values_list("field", "value")
        )
        items = format_html_join(
            "", "<li><strong>{}</strong> {}</li>",
            ((field.replace("_", " ").capitalize(), value) for field, value in answers),
        )
        return format_html("<ul>{}</ul>", items) if items else None

    @admin.display(description="Selected Quote")
    def selected_quote(self, obj):
        quote = getattr(obj, "quote", None)
        if quote is not None:
            days = "day" if quote.duration == 1 else "days"
            return f"{quote.option.title()} · {quote.total} Stars · {quote.duration} {days}"

    @admin.display(description="Deposit funding")
    def deposit_funding(self, obj):
        funding = PaymentAttempt.objects.filter(
            obligation__quote__order=obj,
            obligation__kind="deposit",
            obligation__status="paid",
            customer_id=obj.customer_id,
            status="settled",
        ).values_list("obligation__amount", "credit_applied", "external_amount").first()
        if funding is not None:
            amount, credit, stars = funding
            return f"{amount} Stars · {credit} Wallet credits · {stars} external Stars"

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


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
