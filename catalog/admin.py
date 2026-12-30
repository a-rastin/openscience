from django import forms
from django.contrib import admin, messages
from unfold.admin import ModelAdmin

from catalog.models import Rate
from catalog.services import (
    InvalidRate,
    RateVersionConflict,
    update_rate,
    validate_rate_terms,
)


class RateAdminForm(forms.ModelForm):
    version = forms.IntegerField(min_value=1, label="Last seen version")

    class Meta:
        model = Rate
        fields = [
            "base_price",
            "rush_surcharge",
            "standard_days",
            "rush_days",
            "version",
        ]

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
            except RateVersionConflict as exc:
                latest = exc.latest
                messages.error(
                    request,
                    "تعارض نسخه: آخرین نسخه "
                    f"{latest.version} با قیمت پایه {latest.base_price}، "
                    f"هزینهٔ فوری {latest.rush_surcharge} و "
                    f"{latest.standard_days} / {latest.rush_days} روز است.",
                )
                method = request.method
                request.method = "GET"
                try:
                    response = super().changeform_view(
                        request, object_id, form_url, extra_context
                    )
                finally:
                    request.method = method
                response.status_code = 409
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
        )
