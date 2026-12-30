from django import forms
from django.contrib import admin
from unfold.admin import ModelAdmin

from access.models import Configuration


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
