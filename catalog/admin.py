import logging
import uuid

from django import forms
from django.contrib import admin, messages
from django.db import DatabaseError
from unfold.admin import ModelAdmin

from catalog.models import Rate
from catalog.services import (
    InvalidRate,
    RateVersionConflict,
    update_rate,
    validate_rate_terms,
)

logger = logging.getLogger(__name__)


class RateAdminForm(forms.ModelForm):
    version = forms.IntegerField(min_value=1, label="Last seen version")
    correlation_key = forms.CharField(
        required=False, max_length=64, label="Correlation key"
    )
    reason = forms.CharField(required=False, label="Reason")

    class Meta:
        model = Rate
        fields = [
            "base_price",
            "rush_surcharge",
            "standard_days",
            "rush_days",
            "version",
            "correlation_key",
            "reason",
        ]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if not self.is_bound:
            self.initial.setdefault("correlation_key", uuid.uuid4().hex)

    def clean(self):
        cleaned_data = super().clean()
        terms = [
            cleaned_data.get("base_price"),
            cleaned_data.get("rush_surcharge"),
            cleaned_data.get("standard_days"),
            cleaned_data.get("rush_days"),
        ]
        if all(value is not None for value in terms):
            try:
                validate_rate_terms(*terms)
            except InvalidRate as error:
                raise forms.ValidationError(str(error))
        return cleaned_data


@admin.register(Rate)
class RateAdmin(ModelAdmin):
    form = RateAdminForm
    actions = None
    list_display = (
        "offering",
        "degree",
        "base_price",
        "rush_surcharge",
        "standard_days",
        "rush_days",
        "version",
    )
    fieldsets = (
        (
            None,
            {
                "fields": (
                    "offering",
                    "degree",
                    "version",
                    "base_price",
                    "rush_surcharge",
                    "standard_days",
                    "rush_days",
                    "correlation_key",
                    "reason",
                )
            },
        ),
    )
    readonly_fields = ("offering", "degree")

    def has_add_permission(self, request):
        return False

    def has_delete_permission(self, request, obj=None):
        return False

    def changeform_view(
        self, request, object_id=None, form_url="", extra_context=None
    ):
        if request.method == "POST" and object_id:
            try:
                return super().changeform_view(
                    request, object_id, form_url, extra_context
                )
            except (RateVersionConflict, DatabaseError) as exc:
                if isinstance(exc, RateVersionConflict):
                    latest = exc.latest
                    messages.error(
                        request,
                        "تعارض نسخه: آخرین نسخه "
                        f"{latest.version} با قیمت پایه {latest.base_price}، "
                        f"هزینهٔ فوری {latest.rush_surcharge} و "
                        f"{latest.standard_days} / {latest.rush_days} روز است.",
                    )
                    status = 409
                else:
                    logger.error(
                        "manager_action_failed operation=update_rate reason=database_error"
                    )
                    messages.error(
                        request,
                        "The rate change could not be saved with its audit entry. "
                        "Retry the same change.",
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
        update_rate(
            obj.pk,
            expected_version=form.cleaned_data["version"],
            base_price=form.cleaned_data["base_price"],
            rush_surcharge=form.cleaned_data["rush_surcharge"],
            standard_days=form.cleaned_data["standard_days"],
            rush_days=form.cleaned_data["rush_days"],
            actor=request.user,
            correlation_key=(
                form.cleaned_data.get("correlation_key") or uuid.uuid4().hex
            ),
            reason=form.cleaned_data.get("reason", ""),
        )
