from datetime import datetime, time, timedelta, timezone

from django import forms
from django.contrib import admin
from django.template.response import TemplateResponse
from django.views.decorators.http import require_safe
from unfold.widgets import UnfoldAdminTextInputWidget

from orders.services import TEHRAN_TZ, parse_tehran_datetime
from payments.reports import external_stars, settled_value, wallet_credit


class TehranDateField(forms.CharField):
    widget = UnfoldAdminTextInputWidget(attrs={"dir": "ltr"})

    def clean(self, value):
        date = super().clean(value)
        try:
            return parse_tehran_datetime(f"{date} 00:00")
        except (ValueError, OverflowError) as error:
            raise forms.ValidationError("Enter a valid Solar Hijri date.") from error


class TehranDateRangeForm(forms.Form):
    start = TehranDateField(label="Start date (Solar Hijri)", max_length=10)
    end = TehranDateField(label="End date (Solar Hijri)", max_length=10)

    def clean(self):
        cleaned = super().clean()
        start = cleaned.get("start")
        end = cleaned.get("end")
        if start is None or end is None:
            return cleaned
        if start > end:
            self.add_error("end", "End date must be on or after the start date.")
            return cleaned
        try:
            next_day = end.astimezone(TEHRAN_TZ).date() + timedelta(days=1)
            cleaned["stop"] = datetime.combine(
                next_day, time.min, tzinfo=TEHRAN_TZ
            ).astimezone(timezone.utc)
        except OverflowError:
            self.add_error("end", "Enter a valid Solar Hijri date.")
        return cleaned


@require_safe
def external_stars_report(request):
    form = TehranDateRangeForm(request.GET or None)
    context = {
        **admin.site.each_context(request),
        "title": "External Stars receipts",
        "form": form,
    }
    status = 200
    if form.is_valid():
        context.update(external_stars(form.cleaned_data["start"], form.cleaned_data["stop"]))
    elif form.is_bound:
        status = 400
    request.current_app = admin.site.name
    return TemplateResponse(
        request, "admin/payments/external_stars.html", context, status=status
    )


@require_safe
def settled_value_report(request):
    form = TehranDateRangeForm(request.GET or None)
    context = {
        **admin.site.each_context(request),
        "title": "Settled installments and Revision fees",
        "form": form,
    }
    status = 200
    if form.is_valid():
        context.update(
            settled_value(
                form.cleaned_data["start"], form.cleaned_data["stop"]
            )
        )
    elif form.is_bound:
        status = 400
    request.current_app = admin.site.name
    return TemplateResponse(
        request, "admin/payments/settled_value.html", context, status=status
    )


@require_safe
def wallet_credit_report(request):
    form = TehranDateRangeForm(request.GET or None)
    context = {
        **admin.site.each_context(request),
        "title": "Outstanding Wallet credit",
        "form": form,
    }
    status = 200
    if form.is_valid():
        context.update(
            wallet_credit(
                form.cleaned_data["start"], form.cleaned_data["stop"]
            )
        )
    elif form.is_bound:
        status = 400
    request.current_app = admin.site.name
    return TemplateResponse(
        request, "admin/payments/wallet_credit.html", context, status=status
    )
