import logging
import uuid
from datetime import datetime as datetime_type

from django import forms
from django.contrib import admin, messages
from django.db import DatabaseError
from unfold.admin import ModelAdmin

from catalog.models import Offering
from orders.services import format_tehran_datetime, parse_tehran_datetime
from wallet.models import (
    DiscountCode,
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.promotions import (
    DiscountCodeConflict,
    DiscountCodeStale,
    issue_discount_code,
    update_discount_code,
)

logger = logging.getLogger(__name__)


class TehranSolarHijriDateTimeField(forms.CharField):
    def prepare_value(self, value):
        if value in self.empty_values:
            return ""
        if isinstance(value, datetime_type):
            return format_tehran_datetime(value, include_seconds=True)
        return super().prepare_value(value)

    def to_python(self, value):
        if value in self.empty_values:
            return None
        if isinstance(value, datetime_type):
            return value
        try:
            return parse_tehran_datetime(value)
        except ValueError as exc:
            raise forms.ValidationError(
                "Enter a Tehran Solar Hijri date and time like 1404/01/01 00:30."
            ) from exc

    def clean(self, value):
        value = super().clean(value)
        if value is not None and value.tzinfo is None:
            raise forms.ValidationError("Deadline must be a timezone-aware instant.")
        return value


class DiscountCodeAdminForm(forms.ModelForm):
    scope = forms.ChoiceField(
        choices=[("shop", "Shop-wide"), ("selected", "Selected offerings")],
        required=False,
        label="Offering scope",
    )
    offering_scope = forms.ModelMultipleChoiceField(
        queryset=Offering.objects.all(),
        required=False,
        widget=forms.CheckboxSelectMultiple,
        label="Selected offerings",
    )
    deadline = TehranSolarHijriDateTimeField(
        required=False, label="Redemption deadline (Tehran Solar Hijri)"
    )
    version = forms.IntegerField(min_value=1, initial=1, label="Last seen version")
    correlation_key = forms.CharField(
        required=False, max_length=64, label="Correlation key"
    )
    reason = forms.CharField(required=False, label="Reason")

    class Meta:
        model = DiscountCode
        fields = [
            "code",
            "amount",
            "scope",
            "offering_scope",
            "deadline",
            "version",
            "correlation_key",
            "reason",
        ]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        instance = self.instance
        if instance is not None and instance.pk:
            initial_scope = (
                "selected" if instance.offering_scope.exists() else "shop"
            )
            self.fields["scope"].initial = initial_scope
            self.initial.setdefault("scope", initial_scope)
        else:
            self.fields["version"].initial = 1
            self.initial.setdefault("version", 1)
            self.initial.setdefault("scope", "shop")
        if not self.is_bound:
            self.initial.setdefault("correlation_key", uuid.uuid4().hex)

    def clean_code(self):
        code = self.cleaned_data["code"].strip()
        if not code:
            raise forms.ValidationError("Code cannot be blank.")
        duplicate = DiscountCode.objects.filter(code__iexact=code)
        if self.instance.pk:
            duplicate = duplicate.exclude(pk=self.instance.pk)
        if duplicate.exists():
            raise forms.ValidationError("A Discount Code with this code already exists.")
        return code

    def clean_amount(self):
        amount = self.cleaned_data["amount"]
        if amount <= 0:
            raise forms.ValidationError(
                "Amount must be a positive whole number of Stars."
            )
        return amount

    def clean(self):
        cleaned_data = super().clean()
        scope = cleaned_data.get("scope") or (
            "selected" if cleaned_data.get("offering_scope") else "shop"
        )
        if scope not in {"shop", "selected"}:
            raise forms.ValidationError("Choose shop-wide or selected offerings.")
        offerings = cleaned_data.get("offering_scope")
        if scope == "selected":
            if not offerings:
                raise forms.ValidationError(
                    "Select at least one offering for a selected Discount Code."
                )
        else:
            if offerings:
                raise forms.ValidationError(
                    "A shop-wide Discount Code cannot select offerings."
                )
        cleaned_data["scope"] = scope
        return cleaned_data


@admin.register(DiscountCode)
class DiscountCodeAdmin(ModelAdmin):
    form = DiscountCodeAdminForm
    actions = None
    list_display = (
        "code",
        "amount",
        "scope_display",
        "deadline_display",
        "version",
    )
    fields = (
        "code",
        "amount",
        "scope",
        "offering_scope",
        "deadline",
        "version",
        "correlation_key",
        "reason",
    )
    search_fields = ("code",)

    @admin.display(description="Offering scope")
    def scope_display(self, obj):
        keys = sorted(obj.offering_scope.values_list("key", flat=True))
        return ", ".join(keys) if keys else "Shop-wide"

    @admin.display(description="Deadline")
    def deadline_display(self, obj):
        return (
            format_tehran_datetime(obj.deadline)
            if obj.deadline is not None
            else "—"
        )

    def _stale_message(self, latest):
        keys = sorted(latest.offering_scope.values_list("key", flat=True))
        scope = ", ".join(keys) if keys else "shop-wide"
        deadline = (
            format_tehran_datetime(latest.deadline)
            if latest.deadline is not None
            else "no deadline"
        )
        return (
            f"تعارض نسخه: آخرین نسخه {latest.version} با مبلغ "
            f"{latest.amount} استار، دامنه {scope} و مهلت {deadline} است."
        )

    def changeform_view(
        self, request, object_id=None, form_url="", extra_context=None
    ):
        if request.method == "POST":
            try:
                return super().changeform_view(
                    request, object_id, form_url, extra_context
                )
            except (DiscountCodeConflict, DiscountCodeStale, DatabaseError) as exc:
                if isinstance(exc, DatabaseError):
                    logger.error(
                        "manager_action_failed operation=discount_code reason=database_error"
                    )
                    message = (
                        "The Discount Code could not be saved with its audit entry. "
                        "Retry the same change."
                    )
                    status = 503
                else:
                    message = (
                        self._stale_message(exc.latest)
                        if isinstance(exc, DiscountCodeStale)
                        else str(exc)
                    )
                    status = 409
                messages.error(request, message)
                method = request.method
                request.method = "GET"
                try:
                    response = super().changeform_view(
                        request, object_id, form_url, extra_context
                    )
                finally:
                    request.method = method
                response.status_code = status
                return response
        return super().changeform_view(
            request, object_id, form_url, extra_context
        )

    def save_form(self, request, form, change):
        terms = {
            "code": form.cleaned_data["code"],
            "amount": form.cleaned_data["amount"],
            "offering_scope": (
                None
                if form.cleaned_data["scope"] == "shop"
                else list(form.cleaned_data["offering_scope"])
            ),
            "deadline": form.cleaned_data["deadline"],
            "actor": request.user,
            "correlation_key": (
                form.cleaned_data.get("correlation_key") or None
            ),
            "reason": form.cleaned_data.get("reason", ""),
        }
        if change:
            return update_discount_code(
                form.instance.pk,
                expected_version=form.cleaned_data["version"],
                **terms,
            )
        return issue_discount_code(**terms)

    def save_model(self, request, obj, form, change):
        pass

    def save_related(self, request, form, formsets, change):
        pass

    def has_delete_permission(self, request, obj=None):
        return False


class ReadOnlyWalletAdmin(ModelAdmin):
    actions = None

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
