from datetime import timedelta, timezone

from django import forms
from django.contrib import admin
from django.template.response import TemplateResponse
from django.views.decorators.http import require_safe

from orders.services import TEHRAN_TZ, parse_tehran_datetime
from payments.reports import gross_external_stars


class TehranDateField(forms.CharField):
    def clean(self, value):
        date = super().clean(value)
        try:
            return parse_tehran_datetime(f"{date} 00:00")
        except (ValueError, OverflowError) as error:
            raise forms.ValidationError("Enter a valid Solar Hijri date.") from error


class TehranDateRangeForm(forms.Form):
    start = TehranDateField(label="Start date (Solar Hijri)", max_length=10)
    end = TehranDateField(label="End date (Solar Hijri)", max_length=10)


@require_safe
def external_stars_report(request):
    form = TehranDateRangeForm(request.GET or None)
    context = {
        **admin.site.each_context(request),
        "title": "External Stars receipts",
        "form": form,
    }
    if form.is_valid():
        start = form.cleaned_data["start"]
        end = form.cleaned_data["end"].astimezone(TEHRAN_TZ)
        stop = (end + timedelta(days=1)).astimezone(timezone.utc)
        context["net_stars"] = gross_external_stars(start, stop)
    request.current_app = admin.site.name
    return TemplateResponse(request, "admin/payments/external_stars.html", context)
