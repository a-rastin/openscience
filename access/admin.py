import logging
import uuid

from django import forms
from django.contrib import admin, messages
from django.contrib.auth import get_permission_codename
from django.core.exceptions import PermissionDenied
from django.db import DatabaseError
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import path, reverse
from unfold.admin import ModelAdmin

from access.configuration import (
    ConfigurationConflict,
    InvalidConfiguration,
    normalize_support_email,
    normalize_support_telegram,
    normalize_synthetic_data_terms,
    normalize_terms,
    update_configuration,
)
from access.customers import (
    CustomerProfileConflict,
    CustomerProfileRetryConflict,
    InvalidCustomerProfile,
    update_customer_profile,
)
from access.models import Configuration, Customer
from orders.services import customer_order_history
from referrals.services import customer_referral_history
from wallet.services import (
    AdjustmentConflict,
    AdjustmentStale,
    InsufficientCredit,
    InvalidAdjustment,
    adjust_wallet,
    wallet_balance,
)

logger = logging.getLogger(__name__)


class ConfigurationAdminForm(forms.ModelForm):
    terms = forms.CharField(required=True, widget=forms.Textarea)
    support_telegram = forms.CharField(required=False, max_length=255)
    support_email = forms.EmailField(required=False, max_length=254)
    synthetic_data_terms = forms.CharField(
        required=True, widget=forms.Textarea
    )
    version = forms.IntegerField(min_value=1, label="Last seen version")
    correlation_key = forms.CharField(
        required=False, max_length=64, label="Correlation key"
    )
    reason = forms.CharField(required=False, label="Reason")

    class Meta:
        model = Configuration
        fields = [
            "terms",
            "support_telegram",
            "support_email",
            "synthetic_data_terms",
            "version",
            "correlation_key",
            "reason",
        ]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if self.is_bound and self.instance and self.instance.pk:
            data = self.data.copy()
            for field in (
                "terms",
                "support_telegram",
                "support_email",
                "synthetic_data_terms",
            ):
                if field not in data:
                    data[field] = getattr(self.instance, field)
            if "version" not in data:
                data["version"] = str(
                    data.get("expected_version") or self.instance.version
                )
            self.data = data
        elif not self.is_bound and self.instance and self.instance.pk:
            self.initial.setdefault("version", self.instance.version)
        if not self.is_bound:
            self.initial.setdefault("correlation_key", uuid.uuid4().hex)

    def _clean(self, normalizer, field):
        try:
            return normalizer(self.cleaned_data[field])
        except InvalidConfiguration as exc:
            raise forms.ValidationError(str(exc)) from exc

    def clean_terms(self):
        return self._clean(normalize_terms, "terms")

    def clean_support_telegram(self):
        return self._clean(normalize_support_telegram, "support_telegram")

    def clean_support_email(self):
        return self._clean(normalize_support_email, "support_email")

    def clean_synthetic_data_terms(self):
        return self._clean(
            normalize_synthetic_data_terms, "synthetic_data_terms"
        )


@admin.register(Configuration)
class ConfigurationAdmin(ModelAdmin):
    form = ConfigurationAdminForm
    actions = None
    fields = (
        "terms",
        "support_telegram",
        "support_email",
        "synthetic_data_terms",
        "synthetic_data_terms_version",
        "version",
        "correlation_key",
        "reason",
    )
    readonly_fields = ("synthetic_data_terms_version",)

    def has_add_permission(self, request):
        return False

    def has_delete_permission(self, request, obj=None):
        return False

    def changeform_view(
        self, request, object_id=None, form_url="", extra_context=None
    ):
        if request.method == "POST" and object_id:
            status = None
            try:
                return super().changeform_view(
                    request, object_id, form_url, extra_context
                )
            except ConfigurationConflict as exc:
                latest = exc.latest
                messages.error(
                    request,
                    "Configuration changed since it was last read. "
                    f"Latest version is {latest.version}.",
                )
                status = 409
            except InvalidConfiguration as exc:
                messages.error(request, str(exc))
                status = 400
            except DatabaseError:
                logger.error(
                    "manager_action_failed operation=update_configuration "
                    "reason=database_error"
                )
                messages.error(
                    request,
                    "The configuration could not be saved with its audit "
                    "entry. Retry the same change.",
                )
                status = 503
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

    def save_model(self, request, obj, form, change):
        cleaned = form.cleaned_data
        update_configuration(
            expected_version=cleaned["version"],
            terms=cleaned["terms"],
            support_telegram=cleaned["support_telegram"],
            support_email=cleaned["support_email"],
            synthetic_data_terms=cleaned["synthetic_data_terms"],
            actor=request.user,
            correlation_key=cleaned.get("correlation_key") or None,
            reason=cleaned.get("reason", ""),
        )


@admin.register(Customer)
class CustomerAdmin(ModelAdmin):
    actions = None
    list_display = (
        "telegram_id",
        "display_name",
        "wallet_version",
        "created_at",
    )
    fields = ("telegram_id", "display_name", "wallet_version", "created_at")
    readonly_fields = fields
    search_fields = ("telegram_id", "display_name")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False

    def get_urls(self):
        custom = [
            path(
                "<path:object_id>/edit-profile/",
                self.admin_site.admin_view(self.edit_profile_view),
                name="access_customer_edit_profile",
            ),
            path(
                "<path:object_id>/adjust-wallet/",
                self.admin_site.admin_view(self.adjust_wallet_view),
                name="access_customer_adjust_wallet",
            ),
        ]
        return custom + super().get_urls()

    def render_change_form(
        self, request, context, add=False, change=False, form_url="", obj=None
    ):
        if obj is not None:
            referral_history = customer_referral_history(obj)
            context = {
                **context,
                "wallet_balance": wallet_balance(obj),
                "wallet_adjustment_url": reverse(
                    "admin:access_customer_adjust_wallet",
                    args=[obj.pk],
                ),
                "profile_edit_url": reverse(
                    "admin:access_customer_edit_profile",
                    args=[obj.pk],
                ),
                "orders": list(customer_order_history(obj)),
                "inviter": referral_history["inviter"],
                "invited_customers": referral_history["invited_customers"],
                "referral_rewards": referral_history["rewards"],
            }
        return super().render_change_form(
            request, context, add, change, form_url, obj
        )

    def edit_profile_view(self, request, object_id):
        customer = get_object_or_404(Customer, pk=object_id)
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        template = "admin/access/customer/edit_profile.html"
        correlation_key = uuid.uuid4().hex
        context = {
            "title": "Edit Customer display name",
            "customer": customer,
            "values": {
                "display_name": customer.display_name,
                "expected_version": str(customer.version),
                "correlation_key": correlation_key,
                "reason": "",
            },
        }
        if request.method == "POST":
            values = {
                "display_name": request.POST.get("display_name", ""),
                "expected_version": request.POST.get("expected_version", ""),
                "correlation_key": request.POST.get("correlation_key", ""),
                "reason": request.POST.get("reason", ""),
            }
            context["values"] = values
            try:
                raw_version = values["expected_version"].strip()
                if (
                    not raw_version.isascii()
                    or not raw_version.isdigit()
                    or int(raw_version) < 1
                ):
                    raise InvalidCustomerProfile(
                        "expected_version must be a positive whole number"
                    )
                key = values["correlation_key"].strip() or uuid.uuid4().hex
                update_customer_profile(
                    customer.pk,
                    expected_version=int(raw_version),
                    display_name=values["display_name"],
                    actor=request.user,
                    correlation_key=key,
                    reason=values["reason"],
                )
            except InvalidCustomerProfile as exc:
                context["error"] = str(exc)
                return render(request, template, context, status=400)
            except CustomerProfileConflict as exc:
                latest = exc.customer
                context["customer"] = latest
                context["values"] = {
                    **values,
                    "display_name": latest.display_name,
                    "expected_version": str(latest.version),
                }
                context["error"] = (
                    "Customer changed since it was last read. "
                    f"Latest version is {latest.version}."
                )
                return render(request, template, context, status=409)
            except CustomerProfileRetryConflict:
                customer.refresh_from_db()
                context["customer"] = customer
                context["values"] = {
                    **values,
                    "display_name": customer.display_name,
                    "expected_version": str(customer.version),
                }
                context["error"] = (
                    "Correlation key belongs to a different profile change."
                )
                return render(request, template, context, status=409)
            except DatabaseError:
                logger.error(
                    "manager_action_failed operation=update_customer_profile "
                    "reason=database_error"
                )
                context["error"] = (
                    "The profile could not be saved with its audit entry. "
                    "Retry the same change."
                )
                return render(request, template, context, status=503)
            messages.success(request, "Customer profile updated.")
            return redirect(
                reverse("admin:access_customer_change", args=[object_id])
            )
        return render(request, template, context)

    def adjust_wallet_view(self, request, object_id):
        customer = get_object_or_404(Customer, pk=object_id)
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        balance = wallet_balance(customer)
        template = "admin/access/customer/adjust_wallet.html"
        context = {
            "title": "Adjust Wallet credit",
            "customer": customer,
            "balance": balance,
            "correlation_key": uuid.uuid4().hex,
            "values": {},
        }
        if request.method == "POST":
            values = {
                "operation": request.POST.get("operation", ""),
                "amount": request.POST.get("amount", ""),
                "reason": request.POST.get("reason", ""),
                "expected_version": request.POST.get("expected_version", ""),
                "correlation_key": request.POST.get("correlation_key", ""),
            }
            context["values"] = values
            try:
                operation = values["operation"]
                if operation not in {"credit", "debit"}:
                    raise InvalidAdjustment("operation must be credit or debit")
                raw_amount = values["amount"].strip()
                if not raw_amount.isascii() or not raw_amount.isdigit():
                    raise InvalidAdjustment(
                        "amount must be a positive whole number of Stars"
                    )
                amount = int(raw_amount)
                if amount <= 0:
                    raise InvalidAdjustment(
                        "amount must be a positive whole number of Stars"
                    )
                if operation == "debit":
                    amount = -amount
                raw_version = values["expected_version"].strip()
                if not raw_version.isascii() or not raw_version.isdigit():
                    raise InvalidAdjustment(
                        "expected_version must be a whole number"
                    )
                adjust_wallet(
                    customer,
                    amount,
                    reason=values["reason"],
                    actor=request.user,
                    correlation_key=values["correlation_key"],
                    expected_version=int(raw_version),
                )
            except InvalidAdjustment as exc:
                context["error"] = str(exc)
                return render(request, template, context, status=400)
            except AdjustmentConflict as exc:
                context["error"] = str(exc)
                return render(request, template, context, status=409)
            except AdjustmentStale as exc:
                customer.refresh_from_db()
                context["customer"] = customer
                context["balance"] = wallet_balance(customer)
                context["error"] = (
                    "Wallet changed since it was last read. "
                    f"Latest version is {exc.customer.wallet_version}."
                )
                return render(request, template, context, status=409)
            except InsufficientCredit as exc:
                context["error"] = str(exc)
                return render(request, template, context, status=409)
            except DatabaseError:
                logger.error(
                    "manager_action_failed operation=adjust_wallet reason=database_error"
                )
                context["error"] = (
                    "The adjustment could not be saved with its audit entry. "
                    "Retry the same adjustment."
                )
                return render(request, template, context, status=503)
            messages.success(request, "Wallet adjustment committed.")
            return redirect(
                reverse("admin:access_customer_change", args=[object_id])
            )
        return render(request, template, context)
