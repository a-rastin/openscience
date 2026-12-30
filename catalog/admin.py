from django import forms
from django.contrib import admin
from unfold.admin import ModelAdmin

from catalog.models import Rate
from catalog.services import update_rate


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

    def save_model(self, request, obj, form, change):
        update_rate(
            obj.pk,
            base_price=form.cleaned_data["base_price"],
            rush_surcharge=form.cleaned_data["rush_surcharge"],
            standard_days=form.cleaned_data["standard_days"],
            rush_days=form.cleaned_data["rush_days"],
            actor=request.user,
        )
