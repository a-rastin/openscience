import logging
import uuid

from django import forms
from django.contrib import admin, messages
from django.contrib.auth import get_permission_codename
from django.core.exceptions import PermissionDenied
from django.db import DatabaseError
from django.http import Http404
from django.shortcuts import redirect, render
from django.urls import path, reverse
from django.utils.html import format_html
from unfold.admin import ModelAdmin

from access.models import Configuration, Customer
from orders.services import format_tehran_datetime
from outbox.models import NotificationPolicy, OutboxWork, RefundPortion
from outbox.notifications import (
    InvalidNotificationPolicy,
    NotificationPolicyConflict,
    NotificationRetryConflict,
    NotificationRetryNotFound,
    retry_notification,
    update_notification_policy,
)
from outbox.refunds import evidence_summary
from wallet.admin import TehranSolarHijriDateTimeField

logger = logging.getLogger(__name__)


class NotificationPolicyAdminForm(forms.ModelForm):
    message = forms.CharField(
        required=False,
        widget=forms.Textarea(attrs={"dir": "rtl"}),
    )
    recipients = forms.ModelMultipleChoiceField(
        queryset=Customer.objects.all(),
        required=False,
        widget=forms.SelectMultiple(attrs={"dir": "rtl"}),
    )
    scheduled_at = TehranSolarHijriDateTimeField(
        required=False, label="Schedule (Tehran Solar Hijri)"
    )
    optional_notifications_enabled = forms.BooleanField(
        required=False, label="Optional notifications enabled"
    )
    readiness_enabled = forms.BooleanField(
        required=False, label="Readiness notices enabled"
    )
    readiness_recipient = forms.CharField(
        required=False, max_length=32, label="Required readiness recipient"
    )
    version = forms.IntegerField(min_value=1, label="Last seen version")
    correlation_key = forms.CharField(
        required=False, max_length=64, label="Correlation key"
    )
    reason = forms.CharField(required=False, label="Reason")

    class Meta:
        model = NotificationPolicy
        fields = [
            "message",
            "recipients",
            "scheduled_at",
            "optional_notifications_enabled",
            "readiness_enabled",
            "readiness_recipient",
            "version",
            "correlation_key",
            "reason",
        ]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        instance = self.instance
        if instance is not None and instance.pk:
            if not self.is_bound:
                self.initial.setdefault("version", instance.version)
                self.initial.setdefault(
                    "readiness_enabled", instance.readiness_enabled
                )
                self.initial.setdefault(
                    "readiness_recipient", instance.readiness_recipient
                )
                self.initial.setdefault(
                    "optional_notifications_enabled",
                    bool(
                        Configuration.objects.filter(pk=1)
                        .values_list(
                            "optional_notifications_enabled", flat=True
                        )
                        .first()
                    ),
                )
        if not self.is_bound:
            self.initial.setdefault("correlation_key", uuid.uuid4().hex)


@admin.register(NotificationPolicy)
class NotificationPolicyAdmin(ModelAdmin):
    form = NotificationPolicyAdminForm
    actions = None
    fields = (
        "message",
        "recipients",
        "scheduled_at",
        "optional_notifications_enabled",
        "readiness_enabled",
        "readiness_recipient",
        "version",
        "correlation_key",
        "reason",
    )
    list_display = (
        "message",
        "recipient_count",
        "schedule_display",
        "readiness_enabled",
        "readiness_recipient",
        "version",
    )

    @admin.display(description="Recipients")
    def recipient_count(self, obj):
        return obj.recipients.count()

    @admin.display(description="Schedule")
    def schedule_display(self, obj):
        if obj.scheduled_at is None:
            return "—"
        return format_tehran_datetime(obj.scheduled_at, include_seconds=True)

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
                response = super().changeform_view(
                    request, object_id, form_url, extra_context
                )
                adminform = (
                    response.context_data.get("adminform")
                    if getattr(response, "context_data", None)
                    else None
                )
                if (
                    status is None
                    and adminform is not None
                    and adminform.form.errors
                ):
                    response.status_code = 400
                return response
            except NotificationPolicyConflict as exc:
                latest = exc.latest
                messages.error(
                    request,
                    "Notification policy changed since it was last read. "
                    f"Latest version is {latest.version}.",
                )
                status = 409
            except InvalidNotificationPolicy as exc:
                messages.error(request, str(exc))
                status = 400
            except DatabaseError:
                logger.error(
                    "manager_action_failed operation=update_notification_policy "
                    "reason=database_error"
                )
                messages.error(
                    request,
                    "The notification policy could not be saved with its "
                    "audit entry. Retry the same change.",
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
        update_notification_policy(
            expected_version=cleaned["version"],
            message=cleaned["message"],
            recipients=list(cleaned["recipients"]),
            scheduled_at=cleaned["scheduled_at"],
            optional_notifications_enabled=cleaned[
                "optional_notifications_enabled"
            ],
            readiness_enabled=cleaned["readiness_enabled"],
            readiness_recipient=cleaned["readiness_recipient"],
            actor=request.user,
            correlation_key=cleaned.get("correlation_key") or None,
            reason=cleaned.get("reason", ""),
        )


def _portion_source(portion):
    if portion.wallet_allocation_id:
        return "wallet_allocation"
    if portion.payment_receipt_id:
        return "telegram_receipt"
    return "telegram_charge"


def _portion_evidence_text(portion):
    return evidence_summary(portion.evidence)


def _refund_progress_lines(obj):
    payload = obj.payload if isinstance(obj.payload, dict) else {}
    reference = payload.get("order_reference") or payload.get("reference")
    portions = list(obj.refund_portions.order_by("id"))
    total = payload.get("deposit_amount")
    if (
        isinstance(total, bool)
        or not isinstance(total, int)
        or total <= 0
    ):
        total = sum(portion.amount for portion in portions)
    completed = sum(
        portion.amount for portion in portions if portion.status == "completed"
    )
    remaining = max(total - completed, 0)
    lines = [
        f"Refund progress for {reference or '-'}: "
        f"completed {completed} of {total} Stars; remaining {remaining} Stars"
    ]
    for portion in portions:
        if (
            portion.status == "completed"
            and portion.wallet_allocation_id
        ):
            status = "restored"
        elif portion.status == "uncertain":
            status = "pending verification"
        else:
            status = portion.status
        evidence = _portion_evidence_text(portion)
        line = (
            f"{portion.portion_key} · {_portion_source(portion)} · "
            f"{portion.amount} Stars · {status}"
        )
        if evidence:
            line += f" · {evidence}"
        lines.append(line)
    return lines


@admin.register(OutboxWork)
class OutboxWorkAdmin(ModelAdmin):
    actions = None
    list_display = (
        "effect_key",
        "work_type",
        "status",
        "target",
        "target_version",
        "attempt_count",
        "failure_reason",
        "unresolved_portions",
        "refund_progress_display",
        "next_retry_at",
    )
    list_filter = ("work_type", "status")
    search_fields = ("effect_key",)
    readonly_fields = (
        "refund_progress_display",
        *tuple(field.name for field in OutboxWork._meta.fields),
    )

    def get_urls(self):
        return [
            path(
                "<int:work_id>/retry-notification/",
                self.admin_site.admin_view(self.retry_notification_view),
                name="outbox_outboxwork_retry_notification",
            ),
            *super().get_urls(),
        ]

    @admin.display(description="Target")
    def target(self, obj):
        payload = obj.payload if isinstance(obj.payload, dict) else {}
        return (
            payload.get("order_reference")
            or payload.get("reference")
            or "-"
        )

    def retry_notification_view(self, request, work_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        work = OutboxWork.objects.filter(pk=work_id).first()
        if work is None or work.work_type != "notification":
            raise Http404
        template = "admin/outbox/outboxwork/retry_notification.html"
        correlation_key = request.POST.get("correlation_key", "").strip()
        reason = request.POST.get("reason", "").strip()
        error = None
        status = 200
        if request.method == "POST":
            try:
                retried = retry_notification(
                    work.pk,
                    actor=request.user,
                    correlation_key=correlation_key,
                    reason=reason,
                )
            except NotificationRetryNotFound:
                raise Http404
            except NotificationRetryConflict as exc:
                if exc.reason == "notification_completed":
                    error = "This notice is already completed and cannot be retried."
                elif exc.reason == "notification_not_failed":
                    error = "Only a failed notification can be retried."
                elif exc.reason == "retry_key_conflict":
                    error = "Retry key belongs to a different recovery action."
                elif exc.reason == "invalid_correlation_key":
                    error = "Retry key must be between 1 and 64 characters."
                    status = 400
                else:
                    error = "This notice cannot be retried."
                if exc.reason != "invalid_correlation_key":
                    status = 409
            except ValueError as exc:
                error = str(exc)
                status = 400
            except DatabaseError:
                logger.error(
                    "manager_action_failed operation=retry_notification "
                    "reason=database_error"
                )
                error = (
                    "The recovery action could not be saved with its audit "
                    "entry. Retry the same action."
                )
                status = 503
            else:
                messages.success(request, "Notification retry queued.")
                return redirect(
                    reverse(
                        "admin:outbox_outboxwork_change",
                        args=[retried.pk],
                        current_app=self.admin_site.name,
                    )
                )
        return render(
            request,
            template,
            {
                "title": "Retry notification",
                "work": work,
                "correlation_key": correlation_key or uuid.uuid4().hex,
                "reason": reason,
                "error": error,
            },
            status=status,
        )

    @admin.display(description="Unresolved portions")
    def unresolved_portions(self, obj):
        return ", ".join(
            f"{portion.portion_key}:{portion.status}"
            for portion in obj.refund_portions.exclude(status="completed")
        )

    @admin.display(description="Refund progress")
    def refund_progress_display(self, obj):
        if obj.work_type != "refund":
            return "-"
        lines = _refund_progress_lines(obj)
        return format_html(
            "{}",
            " | ".join(lines),
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(RefundPortion)
class RefundPortionAdmin(ModelAdmin):
    actions = None
    list_display = (
        "portion_key",
        "source",
        "amount",
        "status",
        "ledger_evidence",
        "work",
    )
    list_filter = ("status",)
    search_fields = ("portion_key",)
    readonly_fields = (
        "portion_key",
        "source",
        "amount",
        "status",
        "ledger_evidence",
        "evidence",
        "work",
        "updated_at",
    )

    @admin.display(description="Source")
    def source(self, obj):
        return _portion_source(obj)

    @admin.display(description="Ledger evidence")
    def ledger_evidence(self, obj):
        evidence = obj.evidence if isinstance(obj.evidence, dict) else {}
        if evidence.get("ledger_entry_id") is not None:
            return f"ledger_entry_id={evidence['ledger_entry_id']}"
        return _portion_evidence_text(obj)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
