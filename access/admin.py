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
    class Meta:
        model = Configuration
        fields = ["synthetic_data_terms"]

    def clean_synthetic_data_terms(self):
        value = self.cleaned_data["synthetic_data_terms"]
        if not value.strip():
            raise forms.ValidationError("Synthetic Data terms cannot be empty.")
        return value


@admin.register(Configuration)
class ConfigurationAdmin(ModelAdmin):
    form = ConfigurationAdminForm
    actions = None
    fields = ("synthetic_data_terms", "synthetic_data_terms_version")
    readonly_fields = ("synthetic_data_terms_version",)

    def has_add_permission(self, request):
        return False

    def has_delete_permission(self, request, obj=None):
        return False

    def save_model(self, request, obj, form, change):
        if change:
            previous = (
                Configuration.objects.filter(pk=obj.pk)
                .values_list("synthetic_data_terms", flat=True)
                .first()
            )
            if previous != obj.synthetic_data_terms:
                obj.synthetic_data_terms_version += 1
        super().save_model(request, obj, form, change)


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
