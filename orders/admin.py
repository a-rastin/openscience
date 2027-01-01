from io import BytesIO
from uuid import uuid4

from django import forms
from django.contrib import admin, messages
from django.contrib.auth import get_permission_codename
from django.core.exceptions import PermissionDenied
from django.http import FileResponse, Http404
from django.db import DatabaseError
from django.db.models import Q
from django.shortcuts import redirect, render
from django.urls import path, reverse
from django.utils.decorators import method_decorator
from django.utils.html import format_html, format_html_join
from django.views.decorators.http import require_GET
from unfold.admin import ModelAdmin

from audit.models import ManagerAction
from orders.delivery import (
    DeliveryDeferred,
    DeliveryMembershipUnavailable,
    DeliveryRejected,
    DeliveryResendConflict,
    DeliveryResendNotFound,
    DeliveryResendUnauthorized,
    DeliveryUncertain,
    DeliveryWaitingForMembership,
    attempt_can_resend,
    resend_delivery_attempt,
)
from orders.documents import (
    DeliveryArchiveError,
    DocumentStorageError,
    DocumentUnavailable,
    MirrorRetryConflict,
    MirrorRetryNotFound,
    load_authorized_document,
    mirror_retry_conflict_reason,
    register_delivery_archive,
    retry_document_mirror,
)
from orders.intake import STEP_DEFS
from orders.models import (
    DeliveryAttempt,
    DocumentDeletion,
    DocumentMirror,
    FileReference,
    IntakeAnswer,
    Order,
    RetentionReview,
    SyntheticDataConsent,
)
from orders.retention import (
    RetentionConflict,
    RetentionNotFound,
    RetentionUnauthorized,
    channel_copy_status,
    cleanup_status,
    delete_retained_document,
    retention_documents,
    retry_deletion_cleanup,
    review_retention,
)
from orders.services import (
    OrderAcceptanceNotFound,
    OrderAcceptanceRetryConflict,
    OrderAcceptanceStale,
    OrderAcceptanceUnavailable,
    OrderDeclineNotFound,
    OrderDeclineRetryConflict,
    OrderDeclineStale,
    OrderDeclineUnavailable,
    OrderReadinessNotFound,
    OrderReadinessRetryConflict,
    OrderReadinessStale,
    OrderReadinessUnauthorized,
    OrderReadinessUnavailable,
    accept_order,
    decline_order,
    format_tehran_datetime,
    mark_order_ready,
)
from outbox.refunds import evidence_summary as get_refund_evidence_summary
from outbox.refunds import refund_progress as get_refund_progress
from outbox.telegram import TelegramError
from payments.models import PaymentAttempt
from revisions.models import Revision

SOURCE_ANSWER_PURPOSES = {
    field: field for field, definition in STEP_DEFS.items() if definition["kind"] == "file"
} | {"comments_file": "comments"}


def _synthetic_data_consent(order):
    if order.offering != "thesis":
        return None
    consent = getattr(order, "synthetic_data_consent", None)
    if consent is None or consent.customer_id != order.customer_id:
        return None
    if IntakeAnswer.objects.filter(
        draft__order=order, field__in=("findings", "data"), value="yes",
    ).exists():
        return None
    return consent


def _source_documents(order):
    answers = IntakeAnswer.objects.filter(
        draft__order=order, field__in=SOURCE_ANSWER_PURPOSES,
    ).values_list("field", "value")
    sources = {
        reference: SOURCE_ANSWER_PURPOSES[field]
        for field, reference in answers
        if isinstance(reference, str)
    }
    documents = FileReference.objects.filter(
        order=order, available=True, reference__in=sources,
    ).exclude(storage_path="").order_by("id")
    return [file for file in documents if sources[file.reference] == file.purpose]


@admin.register(Order)
class OrderReviewAdmin(ModelAdmin):
    actions = None
    list_display = ("reference", "title", "customer", "offering", "version")
    fields = (
        *list_display,
        "researcher_name", "degree", "intake_answers", "instructions",
        "source_documents", "consent_evidence", "selected_quote",
        "deposit_funding", "final_payment_funding", "delivery_deadline",
        "revision_deadline", "latest_revision", "refund_progress",
        "delivery_attempts",
    )
    readonly_fields = fields
    search_fields = ("reference", "title")
    list_select_related = ("customer",)

    def get_queryset(self, request):
        queryset = super().get_queryset(request)
        resolver = request.resolver_match
        if resolver is not None and resolver.url_name == "orders_order_change":
            return queryset
        return queryset.filter(state="awaiting_review")

    def get_urls(self):
        return [
            path(
                "<int:order_id>/accept/",
                self.admin_site.admin_view(self.accept_order_view),
                name="orders_order_accept",
            ),
            path(
                "<int:order_id>/decline/",
                self.admin_site.admin_view(self.decline_order_view),
                name="orders_order_decline",
            ),
            path(
                "<int:order_id>/documents/<int:document_id>/",
                self.admin_site.admin_view(self.download_document),
                name="orders_order_download_document",
            ),
            path(
                "<int:order_id>/archive/",
                self.admin_site.admin_view(self.upload_archive_view),
                name="orders_order_upload_archive",
            ),
            path(
                "<int:order_id>/ready/",
                self.admin_site.admin_view(self.mark_ready_view),
                name="orders_order_mark_ready",
            ),
            *super().get_urls(),
        ]

    @admin.display(description="Delivery deadline")
    def delivery_deadline(self, obj):
        if obj.due_at is None:
            return "-"
        return format_tehran_datetime(obj.due_at)

    @admin.display(description="Revision deadline")
    def revision_deadline(self, obj):
        due = obj.revision_due_at
        if due is None:
            revision = (
                Revision.objects.filter(order=obj, due_at__isnull=False)
                .order_by("-id")
                .first()
            )
            due = revision.due_at if revision is not None else None
        if due is None:
            return "-"
        return format_tehran_datetime(due)

    @admin.display(description="Latest Revision")
    def latest_revision(self, obj):
        revision = Revision.objects.filter(order=obj).order_by("-id").first()
        if revision is None:
            return None
        if revision.eligibility == "free" or revision.fee == 0:
            fee_status = "Free · 0 Stars"
        elif revision.fee_settled_at is not None:
            fee_status = f"{revision.fee} Stars settled"
        else:
            fee_status = f"{revision.fee} Stars unpaid"
        links = [
            format_html(
                '<a href="{}">Open Revision</a>',
                reverse(
                    "admin:revisions_revision_change", args=[revision.pk]
                ),
            )
        ]
        if revision.status in {"awaiting_fee", "awaiting_confirmation"}:
            links.append(
                format_html(
                    '<a href="{}">Confirm Revision</a>',
                    reverse(
                        "admin:revisions_revision_confirm",
                        args=[revision.pk],
                    ),
                )
            )
        if revision.status == "confirmed":
            links.append(
                format_html(
                    '<a href="{}">Mark revised files ready</a>',
                    reverse(
                        "admin:revisions_revision_mark_ready",
                        args=[revision.pk],
                    ),
                )
            )
        return format_html(
            "<p>{} · Version {} · {} · {} · {}</p><p>{}</p>",
            revision.reference,
            revision.version,
            revision.eligibility,
            fee_status,
            revision.status,
            format_html_join(" | ", "{}", ((link,) for link in links)),
        )

    @admin.display(description="Refund progress")
    def refund_progress(self, obj):
        if obj.state != "declined":
            return "-"
        progress = get_refund_progress(obj.reference)
        if not progress["portions"]:
            return "No refund recorded"
        summary = (
            f"{progress['completed']} of {progress['total']} Stars "
            f"completed; {progress['remaining']} Stars remaining"
        )
        work = progress["work"]
        if work is not None and work.attempt_count:
            summary += (
                f" · status {work.status} · attempts {work.attempt_count}"
            )
            if work.failure_reason:
                summary += f" · {work.failure_reason}"
        lines = [summary]
        for portion in progress["portions"]:
            if portion.status == "completed" and portion.wallet_allocation_id:
                status = "restored"
            elif portion.status == "uncertain":
                status = "pending verification"
            else:
                status = portion.status
            if portion.wallet_allocation_id:
                source = f"Wallet allocation #{portion.wallet_allocation_id}"
            elif portion.payment_receipt_id:
                source = f"Telegram receipt #{portion.payment_receipt_id}"
                if portion.telegram_payment_charge_id:
                    source += f" ({portion.telegram_payment_charge_id})"
            else:
                source = portion.portion_key
            evidence = get_refund_evidence_summary(portion.evidence)
            line = f"{source}: {portion.amount} Stars {status}"
            if evidence:
                line += f" {evidence}"
            lines.append(line)
        return " | ".join(lines)

    @admin.display(description="Delivery attempts")
    def delivery_attempts(self, obj):
        attempts = list(DeliveryAttempt.objects.filter(order=obj).order_by("id"))
        if not attempts:
            return None
        items = []
        for attempt in attempts:
            resend = ""
            if attempt_can_resend(attempt):
                resend_url = reverse(
                    "admin:orders_deliveryattempt_resend",
                    args=[attempt.pk],
                )
                resend = format_html(
                    ' · <a href="{}">Controlled resend</a>', resend_url
                )
            attempt_url = reverse(
                "admin:orders_deliveryattempt_change",
                args=[attempt.pk],
            )
            items.append(
                format_html(
                    '<li><a href="{}">Attempt #{}</a> · v{} · {} · {}{}{}</li>',
                    attempt_url,
                    attempt.pk,
                    attempt.version,
                    attempt.kind,
                    attempt.status,
                    f" · {attempt.failure_reason}" if attempt.failure_reason else "",
                    resend,
                )
            )
        return format_html(
            "<ul>{}</ul>",
            format_html_join("", "{}", ((item,) for item in items)),
        )

    def render_change_form(
        self, request, context, add=False, change=False, form_url="", obj=None
    ):
        if obj is not None:
            context = {
                **context,
                "accept_url": reverse(
                    "admin:orders_order_accept",
                    args=[obj.pk],
                ),
                "decline_url": reverse(
                    "admin:orders_order_decline",
                    args=[obj.pk],
                ),
                "upload_archive_url": (
                    reverse(
                        "admin:orders_order_upload_archive",
                        args=[obj.pk],
                    )
                    if obj.state
                    in {
                        "accepted",
                        "ready_for_final_payment",
                        "paid_awaiting_delivery",
                        "delivered",
                    }
                    else None
                ),
                "mark_ready_url": (
                    reverse(
                        "admin:orders_order_mark_ready",
                        args=[obj.pk],
                    )
                    if obj.state == "accepted"
                    and FileReference.objects.filter(
                        order=obj,
                        purpose__in=("archive", "delivery", "delivery_archive"),
                        revision__isnull=True,
                        available=True,
                    ).exists()
                    else None
                ),
            }
        return super().render_change_form(
            request, context, add, change, form_url, obj
        )

    def upload_archive_view(self, request, order_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        order = Order.objects.filter(pk=order_id).first()
        if order is None:
            raise Http404
        template = "admin/orders/order/upload_archive.html"
        consent = _synthetic_data_consent(order)
        confirmed_revisions = list(
            Revision.objects.filter(order=order, status="confirmed")
            .order_by("id")
        )

        def render_page(*, status=200, error=None, version=None, key=None):
            return render(
                request,
                template,
                {
                    "title": "Upload delivery archive",
                    "order": order,
                    "consent": consent,
                    "revisions": confirmed_revisions,
                    "expected_version": (
                        version if version is not None else order.version
                    ),
                    "correlation_key": key or uuid4().hex,
                    "reason": (
                        request.POST.get("reason", "")
                        if request.method == "POST"
                        else ""
                    ),
                    "error": error,
                },
                status=status,
            )

        if request.method != "POST":
            return render_page()
        version_raw = next(
            (
                value
                for value in (
                    request.POST.get("expected_version"),
                    request.POST.get("version"),
                    request.POST.get("reviewed_version"),
                )
                if value
            ),
            "",
        ).strip()
        if not version_raw.isascii() or not version_raw.isdigit() or int(version_raw) < 1:
            return render_page(
                status=400,
                error="Reviewed version must be a positive whole number.",
                version=order.version,
            )
        key = next(
            (
                value
                for value in (
                    request.POST.get("correlation_key"),
                    request.POST.get("retry_key"),
                    request.POST.get("idempotency_key"),
                    request.headers.get("Idempotency-Key"),
                )
                if value
            ),
            "",
        )
        if not key:
            key = uuid4().hex
        if len(key) > 64:
            return render_page(
                status=400,
                error="Retry key must be at most 64 characters.",
                version=order.version,
            )
        reason = request.POST.get("reason", "").strip()
        revision_id_raw = next(
            (
                value
                for value in (
                    request.POST.get("revision_id"),
                    request.POST.get("revision"),
                )
                if value
            ),
            "",
        ).strip()
        revision = None
        if revision_id_raw:
            if not revision_id_raw.isascii() or not revision_id_raw.isdigit():
                return render_page(
                    status=400,
                    error="Revision must be a whole number.",
                    version=order.version,
                    key=key,
                )
            revision = Revision.objects.filter(pk=int(revision_id_raw)).first()
            if revision is None:
                raise Http404
        upload = request.FILES.get("archive") or request.FILES.get("file")
        if upload is None:
            return render_page(
                status=400,
                error="Choose a ZIP archive to upload.",
                version=order.version,
                key=key,
            )
        try:
            register_delivery_archive(
                order.pk,
                content=upload.read(),
                filename=upload.name,
                expected_version=int(version_raw),
                actor=request.user,
                correlation_key=key,
                revision=revision,
                reason=reason,
            )
        except DeliveryArchiveError as exc:
            if exc.reason == "unauthorized":
                raise PermissionDenied
            if exc.reason == "archive_too_large":
                return render_page(
                    status=400,
                    error=(
                        "حجم فایل بیشتر از ۵۰ مگابایت است. "
                        "لطفاً فایل کوچک‌تری بفرستید."
                    ),
                    version=order.version,
                    key=key,
                )
            if exc.reason == "archive_stale_version":
                latest = exc.order or order
                return render_page(
                    status=409,
                    error=(
                        "Order changed since review. "
                        f"Latest version is {latest.version}."
                    ),
                    version=latest.version,
                    key=key,
                )
            if exc.reason == "revision_not_confirmed":
                return render_page(
                    status=409,
                    error="Revision is not confirmed.",
                    version=order.version,
                    key=key,
                )
            if exc.reason == "order_not_accepted":
                return render_page(
                    status=409,
                    error="Order is not accepted for delivery.",
                    version=order.version,
                    key=key,
                )
            if exc.reason == "archive_exists":
                return render_page(
                    status=409,
                    error="A delivery archive already exists for this version.",
                    version=order.version,
                    key=key,
                )
            if exc.reason == "archive_retry_conflict":
                return render_page(
                    status=409,
                    error="Retry key belongs to a different archive upload.",
                    version=order.version,
                    key=key,
                )
            if exc.reason == "order_not_found":
                raise Http404
            if exc.reason == "incomplete_archive":
                error = "The archive is missing required files."
                if exc.missing:
                    error += f" Missing formats: {', '.join(exc.missing)}."
            elif exc.reason == "invalid_archive":
                error = "The archive is not valid or is unsafe."
            else:
                error = "The archive upload was rejected."
            return render_page(
                status=400,
                error=error,
                version=order.version,
                key=key,
            )
        except DocumentStorageError:
            return render_page(
                status=503,
                error="The archive could not be stored. Retry the same upload.",
                version=order.version,
                key=key,
            )
        except DatabaseError:
            return render_page(
                status=503,
                error=(
                    "The archive could not be saved with its audit entry. "
                    "Retry the same upload."
                ),
                version=order.version,
                key=key,
            )
        messages.success(request, "Delivery archive registered.")
        return redirect(
            reverse("admin:orders_order_change", args=[order.pk])
        )

    def mark_ready_view(self, request, order_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        order = Order.objects.filter(pk=order_id).first()
        if order is None:
            raise Http404
        template = "admin/orders/order/mark_ready.html"

        def render_page(*, status=200, error=None, version=None, key=None):
            return render(
                request,
                template,
                {
                    "title": "Mark original files ready",
                    "order": order,
                    "expected_version": (
                        version if version is not None else order.version
                    ),
                    "correlation_key": key or uuid4().hex,
                    "reason": (
                        request.POST.get("reason", "")
                        if request.method == "POST"
                        else ""
                    ),
                    "error": error,
                },
                status=status,
            )

        if request.method != "POST":
            return render_page()
        version_raw = next(
            (
                value
                for value in (
                    request.POST.get("expected_version"),
                    request.POST.get("version"),
                    request.POST.get("reviewed_version"),
                )
                if value
            ),
            "",
        ).strip()
        if (
            not version_raw.isascii()
            or not version_raw.isdigit()
            or int(version_raw) < 1
        ):
            return render_page(
                status=400,
                error="Reviewed version must be a positive whole number.",
                version=order.version,
            )
        key = next(
            (
                value
                for value in (
                    request.POST.get("correlation_key"),
                    request.POST.get("retry_key"),
                    request.POST.get("idempotency_key"),
                    request.headers.get("Idempotency-Key"),
                )
                if value
            ),
            "",
        )
        if not key:
            key = uuid4().hex
        if len(key) > 64:
            return render_page(
                status=400,
                error="Retry key must be at most 64 characters.",
                version=order.version,
            )
        reason = request.POST.get("reason", "").strip()
        try:
            ready = mark_order_ready(
                order.pk,
                reviewed_version=int(version_raw),
                actor=request.user,
                correlation_key=key,
                reason=reason,
            )
        except OrderReadinessUnauthorized:
            raise PermissionDenied
        except OrderReadinessNotFound:
            raise Http404
        except OrderReadinessStale as exc:
            order = exc.order
            return render_page(
                status=409,
                error=(
                    "Order changed since review. "
                    f"Latest version is {order.version}."
                ),
                version=order.version,
                key=key,
            )
        except OrderReadinessUnavailable as exc:
            order = exc.order
            if exc.reason == "archive_unavailable":
                error = "No available original delivery archive exists."
            else:
                error = (
                    "Order is not accepted. "
                    f"Latest state is {order.state}. "
                    f"Latest version is {order.version}."
                )
            return render_page(
                status=409,
                error=error,
                version=order.version,
                key=key,
            )
        except OrderReadinessRetryConflict:
            order = Order.objects.filter(pk=order.pk).first() or order
            return render_page(
                status=409,
                error="Retry key belongs to a different readiness action.",
                version=order.version,
                key=key,
            )
        except DatabaseError:
            return render_page(
                status=503,
                error="Readiness could not be saved. Retry the same action.",
                version=order.version,
                key=key,
            )
        messages.success(request, "Original files marked ready.")
        return redirect(
            reverse("admin:orders_order_change", args=[ready.pk])
        )

    def accept_order_view(self, request, order_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        order = Order.objects.filter(pk=order_id).first()
        if order is None:
            raise Http404
        template = "admin/orders/order/accept_order.html"

        def render_page(*, status=200, error=None, version=None, key=None):
            return render(
                request,
                template,
                {
                    "title": "Accept Order",
                    "order": order,
                    "expected_version": (
                        version if version is not None else order.version
                    ),
                    "correlation_key": key or uuid4().hex,
                    "reason": (
                        request.POST.get("reason", "")
                        if request.method == "POST"
                        else ""
                    ),
                    "deadline": (
                        format_tehran_datetime(order.due_at)
                        if order.due_at is not None
                        else ""
                    ),
                    "error": error,
                },
                status=status,
            )

        if request.method != "POST":
            return render_page()
        version_raw = next(
            (
                value
                for value in (
                    request.POST.get("expected_version"),
                    request.POST.get("version"),
                    request.POST.get("reviewed_version"),
                )
                if value
            ),
            "",
        ).strip()
        if not version_raw.isascii() or not version_raw.isdigit() or int(version_raw) < 1:
            return render_page(
                status=400,
                error="Reviewed version must be a positive whole number.",
                version=order.version,
            )
        key = next(
            (
                value
                for value in (
                    request.POST.get("correlation_key"),
                    request.POST.get("retry_key"),
                    request.POST.get("idempotency_key"),
                    request.headers.get("Idempotency-Key"),
                )
                if value
            ),
            "",
        )
        if not key:
            key = uuid4().hex
        if len(key) > 64:
            return render_page(
                status=400,
                error="Retry key must be at most 64 characters.",
                version=order.version,
            )
        reason = request.POST.get("reason", "").strip()
        try:
            accepted = accept_order(
                order.pk,
                reviewed_version=int(version_raw),
                actor=request.user,
                correlation_key=key,
                reason=reason,
            )
        except OrderAcceptanceNotFound:
            raise Http404
        except OrderAcceptanceStale as exc:
            order = exc.order
            return render_page(
                status=409,
                error=(
                    "Order changed since review. "
                    f"Latest version is {order.version}."
                ),
                version=order.version,
                key=key,
            )
        except OrderAcceptanceUnavailable as exc:
            order = exc.order
            if exc.reason == "deposit_unpaid":
                error = "Order has no settled Deposit and cannot be accepted."
            else:
                error = "Order is not awaiting review."
            return render_page(
                status=409,
                error=error,
                version=order.version,
                key=key,
            )
        except OrderAcceptanceRetryConflict:
            order = Order.objects.filter(pk=order.pk).first() or order
            return render_page(
                status=409,
                error="Retry key belongs to a different acceptance.",
                version=order.version,
                key=key,
            )
        except DatabaseError:
            return render_page(
                status=503,
                error=(
                    "Order decision could not be saved with its audit entry. "
                    "Retry the same decision."
                ),
                version=order.version,
                key=key,
            )
        messages.success(request, "Order accepted.")
        return redirect(
            reverse("admin:orders_order_change", args=[accepted.pk])
        )

    def decline_order_view(self, request, order_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        order = Order.objects.filter(pk=order_id).first()
        if order is None:
            raise Http404
        template = "admin/orders/order/decline_order.html"

        def render_page(*, status=200, error=None, version=None, key=None):
            return render(
                request,
                template,
                {
                    "title": "Decline Order",
                    "order": order,
                    "expected_version": (
                        version if version is not None else order.version
                    ),
                    "correlation_key": key or uuid4().hex,
                    "reason": (
                        request.POST.get("reason", "")
                        if request.method == "POST"
                        else ""
                    ),
                    "error": error,
                },
                status=status,
            )

        if request.method != "POST":
            return render_page()
        version_raw = next(
            (
                value
                for value in (
                    request.POST.get("expected_version"),
                    request.POST.get("version"),
                    request.POST.get("reviewed_version"),
                )
                if value
            ),
            "",
        ).strip()
        if not version_raw.isascii() or not version_raw.isdigit() or int(version_raw) < 1:
            return render_page(
                status=400,
                error="Reviewed version must be a positive whole number.",
                version=order.version,
            )
        key = next(
            (
                value
                for value in (
                    request.POST.get("correlation_key"),
                    request.POST.get("retry_key"),
                    request.POST.get("idempotency_key"),
                    request.headers.get("Idempotency-Key"),
                )
                if value
            ),
            "",
        )
        if not key:
            key = uuid4().hex
        if len(key) > 64:
            return render_page(
                status=400,
                error="Retry key must be at most 64 characters.",
                version=order.version,
            )
        reason = request.POST.get("reason", "").strip()
        try:
            declined = decline_order(
                order.pk,
                reviewed_version=int(version_raw),
                actor=request.user,
                correlation_key=key,
                reason=reason,
            )
        except OrderDeclineNotFound:
            raise Http404
        except OrderDeclineStale as exc:
            order = exc.order
            return render_page(
                status=409,
                error=(
                    "Order changed since review. "
                    f"Latest version is {order.version}."
                ),
                version=order.version,
                key=key,
            )
        except OrderDeclineUnavailable as exc:
            order = exc.order
            if exc.reason == "deposit_unpaid":
                error = "Order has no settled Deposit and cannot be declined."
            else:
                error = (
                    "Order is not awaiting review. "
                    f"Latest state is {order.state}. "
                    f"Latest version is {order.version}."
                )
            return render_page(
                status=409,
                error=error,
                version=order.version,
                key=key,
            )
        except OrderDeclineRetryConflict:
            order = Order.objects.filter(pk=order.pk).first() or order
            return render_page(
                status=409,
                error="Retry key belongs to a different decision.",
                version=order.version,
                key=key,
            )
        except DatabaseError:
            return render_page(
                status=503,
                error=(
                    "Order decision could not be saved with its audit entry. "
                    "Retry the same decision."
                ),
                version=order.version,
                key=key,
            )
        messages.success(request, "Order declined.")
        return redirect(
            reverse("admin:orders_order_change", args=[declined.pk])
        )

    @admin.display(description="Intake answers")
    def intake_answers(self, obj):
        answers = (
            IntakeAnswer.objects.filter(draft__order=obj)
            .exclude(
                field__in=(
                    "title",
                    "consent",
                    "instructions",
                    *SOURCE_ANSWER_PURPOSES,
                )
            )
            .order_by("id")
            .values_list("field", "value")
        )
        items = format_html_join(
            "", "<li><strong>{}</strong> {}</li>",
            ((field.replace("_", " ").capitalize(), value) for field, value in answers),
        )
        return format_html("<ul>{}</ul>", items) if items else None

    @admin.display(description="Instructions")
    def instructions(self, obj):
        answer = IntakeAnswer.objects.filter(
            draft__order=obj, field="instructions"
        ).values_list("value", flat=True).first()
        return answer if answer not in (None, "") else None

    @admin.display(description="Source documents")
    def source_documents(self, obj):
        items = format_html_join(
            "",
            '<li><a href="{}">{}</a></li>',
            (
                (
                    reverse(
                        "admin:orders_order_download_document",
                        args=[obj.pk, document.pk],
                        current_app=self.admin_site.name,
                    ),
                    document.purpose.replace("_", " ").capitalize(),
                )
                for document in _source_documents(obj)
            ),
        )
        return format_html("<ul>{}</ul>", items) if items else None

    @admin.display(description="Synthetic Data consent")
    def consent_evidence(self, obj):
        consent = _synthetic_data_consent(obj)
        if consent is None:
            return None
        consent_url = reverse(
            "admin:orders_syntheticdataconsent_change",
            args=[consent.pk],
        )
        return format_html(
            '<p>{}</p><p>Version {} · {} - {} · <time datetime="{}">{}</time></p>'
            '<p><a href="{}">Synthetic Data consent record</a></p>',
            consent.wording,
            consent.wording_version,
            obj.customer.telegram_id,
            obj.customer.display_name,
            consent.accepted_at.isoformat(),
            consent.accepted_at.isoformat(),
            consent_url,
        )

    @method_decorator(require_GET)
    def download_document(self, request, order_id, document_id):
        if not self.has_view_permission(request):
            raise PermissionDenied
        order = self.get_object(request, str(order_id))
        if order is None:
            raise Http404
        if not self.has_view_permission(request, order):
            raise PermissionDenied
        document = next(
            (file for file in _source_documents(order) if file.pk == document_id), None,
        )
        if document is None:
            raise Http404
        try:
            content = load_authorized_document(document)
        except DocumentUnavailable:
            raise Http404 from None
        ManagerAction.objects.create(
            manager=request.user,
            target_type="file_reference",
            target_id=str(document.pk),
            operation="download_order_document",
            correlation_key=uuid4().hex,
            after={"order_reference": order.reference},
        )
        return FileResponse(
            BytesIO(content),
            as_attachment=True,
            filename=document.purpose.replace("_", "-"),
            content_type="application/octet-stream",
        )

    @admin.display(description="Selected Quote")
    def selected_quote(self, obj):
        quote = getattr(obj, "quote", None)
        if quote is not None:
            days = "day" if quote.duration == 1 else "days"
            return f"{quote.option.title()} · {quote.total} Stars · {quote.duration} {days}"

    def _installment_funding(self, obj, kind):
        quote = getattr(obj, "quote", None)
        if quote is None:
            return None
        obligation = quote.obligations.filter(kind=kind).first()
        if obligation is None:
            return None
        funding = PaymentAttempt.objects.filter(
            obligation=obligation,
            customer_id=obj.customer_id,
            status="settled",
        ).values_list("credit_applied", "external_amount").first()
        if funding is not None:
            credit, stars = funding
            return (
                f"{obligation.amount} Stars · {credit} Wallet credits · "
                f"{stars} external Stars"
            )
        return f"{obligation.amount} Stars · {obligation.status}"

    @admin.display(description="Deposit")
    def deposit_funding(self, obj):
        return self._installment_funding(obj, "deposit")

    @admin.display(description="Final Payment")
    def final_payment_funding(self, obj):
        return self._installment_funding(obj, "final_payment")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(DeliveryAttempt)
class DeliveryAttemptAdmin(ModelAdmin):
    actions = None
    list_display = (
        "id",
        "order_reference",
        "version",
        "recipient_telegram_id",
        "status",
        "kind",
        "message_id",
        "sent_at",
        "failure_reason",
        "resend_warning",
        "resend_link",
    )
    list_filter = ("status", "kind")
    search_fields = (
        "order__reference",
        "file_reference__reference",
        "recipient_telegram_id",
    )
    readonly_fields = (
        "order",
        "order_reference",
        "file_reference",
        "work",
        "work_status",
        "source_attempt",
        "kind",
        "version",
        "recipient_telegram_id",
        "status",
        "message_id",
        "sent_at",
        "failure_reason",
        "outcome",
        "duplicate_risk",
        "created_at",
        "updated_at",
    )
    fields = readonly_fields

    def get_queryset(self, request):
        return super().get_queryset(request).select_related(
            "order",
            "file_reference",
            "work",
            "source_attempt",
        )

    def get_urls(self):
        return [
            path(
                "<int:attempt_id>/resend/",
                self.admin_site.admin_view(self.resend_view),
                name="orders_deliveryattempt_resend",
            ),
            *super().get_urls(),
        ]

    @admin.display(description="Order")
    def order_reference(self, obj):
        return obj.order.reference

    @admin.display(description="Work status")
    def work_status(self, obj):
        return obj.work.status if obj.work_id else "-"

    @admin.display(description="Duplicate risk")
    def duplicate_risk(self, obj):
        if obj.status == "uncertain":
            return (
                "Uncertain Telegram outcome: a controlled resend may "
                "deliver a duplicate physical message."
            )
        return "-"

    @admin.display(description="Resend warning")
    def resend_warning(self, obj):
        if obj.status == "uncertain":
            return "Uncertain - resend may create a duplicate physical message"
        return "-"

    @admin.display(description="Controlled resend")
    def resend_link(self, obj):
        if not attempt_can_resend(obj):
            return "-"
        url = reverse(
            "admin:orders_deliveryattempt_resend",
            args=[obj.pk],
            current_app=self.admin_site.name,
        )
        return format_html('<a href="{}">Controlled resend</a>', url)

    def resend_view(self, request, attempt_id):
        if not (
            request.user.is_authenticated
            and request.user.is_active
            and request.user.is_staff
            and request.user.has_perm("orders.change_order")
        ):
            raise PermissionDenied
        attempt = (
            DeliveryAttempt.objects.select_related(
                "order", "file_reference", "work", "source_attempt"
            )
            .filter(pk=attempt_id)
            .first()
        )
        if attempt is None:
            raise Http404
        template = "admin/orders/deliveryattempt/resend_attempt.html"
        error = None
        status = 200
        correlation_key = request.POST.get("correlation_key", "").strip()
        reason = request.POST.get("reason", "").strip()
        if request.method == "POST":
            if not correlation_key or len(correlation_key) > 64:
                error = "Retry key must be between 1 and 64 characters."
                status = 400
            else:
                try:
                    resend_delivery_attempt(
                        attempt.pk,
                        actor=request.user,
                        correlation_key=correlation_key,
                        reason=reason,
                    )
                except DeliveryResendUnauthorized:
                    raise PermissionDenied
                except DeliveryResendNotFound:
                    raise Http404
                except DeliveryResendConflict as exc:
                    if exc.reason == "retry_key_conflict":
                        error = "Retry key belongs to a different resend."
                    elif exc.reason == "resend_not_confirmed":
                        error = "The resend was not confirmed."
                    else:
                        error = "This attempt is no longer uncertain."
                    status = 409
                except DeliveryWaitingForMembership:
                    error = (
                        "Customer has left the public channel. Ask them to "
                        "rejoin before resending."
                    )
                    status = 409
                except DeliveryMembershipUnavailable:
                    error = (
                        "Channel membership could not be verified. "
                        "Retry the resend."
                    )
                    status = 503
                except (DeliveryRejected, DeliveryDeferred) as exc:
                    error = (
                        "Release checks failed before resend: "
                        f"{exc.reason}."
                    )
                    status = 409
                except DeliveryUncertain as exc:
                    error = (
                        "Telegram outcome is still uncertain: "
                        f"{exc.reason}. The attempt was retained."
                    )
                    status = 409
                except TelegramError as exc:
                    error = (
                        "Telegram rejected the resend: "
                        f"{exc.reason}."
                    )
                    status = 409
                except DatabaseError:
                    error = (
                        "The resend could not be saved with its audit entry. "
                        "Retry the same resend."
                    )
                    status = 503
                else:
                    messages.success(
                        request, "Controlled resend confirmed and audited."
                    )
                    return redirect(
                        reverse(
                            "admin:orders_deliveryattempt_changelist",
                            current_app=self.admin_site.name,
                        )
                    )
            attempt = (
                DeliveryAttempt.objects.select_related(
                    "order", "file_reference", "work", "source_attempt"
                )
                .filter(pk=attempt.pk)
                .first()
            )
        return render(
            request,
            template,
            {
                "title": "Controlled resend",
                "attempt": attempt,
                "correlation_key": correlation_key or uuid4().hex,
                "reason": (
                    request.POST.get("reason", "")
                    if request.method == "POST"
                    else ""
                ),
                "error": error,
            },
            status=status,
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(DocumentMirror)
class DocumentMirrorAdmin(ModelAdmin):
    actions = None
    list_display = (
        "id",
        "order_reference",
        "purpose",
        "version",
        "channel_id",
        "message_id",
        "work_status",
        "attempt_count",
        "failure_reason",
        "retry_link",
    )
    list_filter = ("work__status",)
    search_fields = (
        "file_reference__order__reference",
        "work__effect_key",
        "file_reference__purpose",
    )
    readonly_fields = (
        "order_reference",
        "purpose",
        "version",
        "channel_id",
        "message_id",
        "sent_at",
        "work_status",
        "attempt_count",
        "failure_reason",
        "work",
        "file_reference",
        "created_at",
    )
    fields = readonly_fields

    def get_queryset(self, request):
        return super().get_queryset(request).select_related(
            "file_reference", "file_reference__order", "work"
        )

    def get_urls(self):
        return [
            path(
                "<int:mirror_id>/retry/",
                self.admin_site.admin_view(self.retry_view),
                name="orders_documentmirror_retry",
            ),
            *super().get_urls(),
        ]

    @admin.display(description="Order")
    def order_reference(self, obj):
        return obj.file_reference.order.reference

    @admin.display(description="Purpose")
    def purpose(self, obj):
        return obj.file_reference.purpose

    @admin.display(description="Version")
    def version(self, obj):
        return obj.file_reference.version

    @admin.display(description="Status")
    def work_status(self, obj):
        return obj.work.status

    @admin.display(description="Attempts")
    def attempt_count(self, obj):
        return obj.work.attempt_count

    @admin.display(description="Failure reason")
    def failure_reason(self, obj):
        return obj.work.failure_reason or "-"

    @admin.display(description="Retry")
    def retry_link(self, obj):
        if (
            obj.work.completed_at is not None
            or obj.work.outcome is not None
            or obj.message_id is not None
            or mirror_retry_conflict_reason(obj.work) is not None
        ):
            return "-"
        url = reverse(
            "admin:orders_documentmirror_retry",
            args=[obj.pk],
            current_app=self.admin_site.name,
        )
        return format_html('<a href="{}">Retry</a>', url)

    def retry_view(self, request, mirror_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        mirror = (
            DocumentMirror.objects.select_related(
                "file_reference", "file_reference__order", "work"
            )
            .filter(pk=mirror_id)
            .first()
        )
        if mirror is None:
            raise Http404
        template = "admin/orders/documentmirror/retry_mirror.html"
        error = None
        status = 200
        correlation_key = request.POST.get("correlation_key", "").strip()
        reason = request.POST.get("reason", "").strip()
        if request.method == "POST":
            if not correlation_key or len(correlation_key) > 64:
                error = "Retry key must be between 1 and 64 characters."
                status = 400
            else:
                try:
                    retry_document_mirror(
                        mirror.pk,
                        actor=request.user,
                        correlation_key=correlation_key,
                        reason=reason,
                    )
                except MirrorRetryNotFound:
                    raise Http404
                except MirrorRetryConflict as exc:
                    if str(exc) == "mirror_completed":
                        error = "This mirror is already completed."
                    elif str(exc) == "mirror_active":
                        error = "This mirror is currently in progress."
                    elif str(exc) == "document_unavailable":
                        error = "The private document is no longer available."
                    else:
                        error = "This mirror cannot be retried."
                    status = 409
                except DatabaseError:
                    error = (
                        "The retry could not be saved with its audit entry. "
                        "Retry the same action."
                    )
                    status = 503
                else:
                    messages.success(request, "Document mirror queued for retry.")
                    return redirect(
                        reverse(
                            "admin:orders_documentmirror_changelist",
                            current_app=self.admin_site.name,
                        )
                    )
            mirror = (
                DocumentMirror.objects.select_related(
                    "file_reference", "file_reference__order", "work"
                )
                .filter(pk=mirror.pk)
                .first()
            )
        return render(
            request,
            template,
            {
                "title": "Retry document mirror",
                "mirror": mirror,
                "work": mirror.work,
                "correlation_key": correlation_key or uuid4().hex,
                "reason": (
                    request.POST.get("reason", "")
                    if request.method == "POST"
                    else ""
                ),
                "error": error,
            },
            status=status,
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(RetentionReview)
class RetentionReviewAdmin(ModelAdmin):
    actions = None
    list_display = ("reviewed_at", "period_start", "period_end")
    readonly_fields = ("reviewed_at", "period_start", "period_end", "items")
    fields = readonly_fields

    def get_urls(self):
        return [
            path(
                "run-review/",
                self.admin_site.admin_view(self.run_review_view),
                name="orders_retentionreview_run_review",
            ),
            path(
                "<int:file_id>/delete/",
                self.admin_site.admin_view(self.delete_view),
                name="orders_retentionreview_delete",
            ),
            path(
                "<int:file_id>/download/",
                self.admin_site.admin_view(self.download_view),
                name="orders_retentionreview_download",
            ),
            path(
                "<int:deletion_id>/retry/",
                self.admin_site.admin_view(self.retry_view),
                name="orders_retentionreview_retry",
            ),
            *super().get_urls(),
        ]

    def _manager_allowed(self, request):
        user = request.user
        return bool(
            user.is_authenticated
            and user.is_active
            and user.is_staff
            and (
                user.has_perm("orders.change_order")
                or user.has_perm("orders.view_retentionreview")
            )
        )

    def _render_retention(self, request, *, status=200, error=None):
        documents = []
        for document in retention_documents():
            deletion = DocumentDeletion.objects.filter(
                file_reference=document
            ).first()
            documents.append(
                {
                    "file_id": document.pk,
                    "order_reference": document.order.reference,
                    "purpose": document.purpose,
                    "version": document.version,
                    "reference": document.reference,
                    "available": document.available,
                    "channel_copy_status": channel_copy_status(document),
                    "cleanup_status": cleanup_status(document),
                    "deletion_id": deletion.pk if deletion else None,
                    "download_url": reverse(
                        "admin:orders_retentionreview_download",
                        args=[document.pk],
                        current_app=self.admin_site.name,
                    ),
                    "delete_url": reverse(
                        "admin:orders_retentionreview_delete",
                        args=[document.pk],
                        current_app=self.admin_site.name,
                    ),
                    "retry_url": (
                        reverse(
                            "admin:orders_retentionreview_retry",
                            args=[deletion.pk],
                            current_app=self.admin_site.name,
                        )
                        if deletion
                        else None
                    ),
                }
            )
        return render(
            request,
            "admin/orders/retentionreview/retention.html",
            {
                "title": "Document retention",
                "documents": documents,
                "reviews": RetentionReview.objects.order_by("-id")[:20],
                "error": error,
                "review_url": reverse(
                    "admin:orders_retentionreview_run_review",
                    current_app=self.admin_site.name,
                ),
            },
            status=status,
        )

    def delete_view(self, request, file_id):
        if not self._manager_allowed(request):
            raise PermissionDenied
        if request.method != "POST":
            return redirect(
                reverse(
                    "admin:orders_retentionreview_changelist",
                    current_app=self.admin_site.name,
                )
            )
        from outbox import clock

        correlation_key = request.POST.get("correlation_key", "").strip()
        if not correlation_key or len(correlation_key) > 64:
            raise PermissionDenied
        reason = request.POST.get("reason", "").strip()
        try:
            delete_retained_document(
                file_id,
                actor=request.user,
                correlation_key=correlation_key,
                reason=reason,
                now=clock.now(),
            )
        except RetentionNotFound:
            raise Http404
        except RetentionUnauthorized:
            raise PermissionDenied
        except RetentionConflict as exc:
            return self._render_retention(
                request,
                status=409,
                error=f"Deletion was not recorded: {exc.reason}.",
            )
        except DatabaseError:
            return self._render_retention(
                request,
                status=503,
                error=(
                    "Deletion could not be saved with its audit entry. "
                    "Retry the same action."
                ),
            )
        messages.success(request, "Retained document deleted.")
        return redirect(
            reverse(
                "admin:orders_retentionreview_changelist",
                current_app=self.admin_site.name,
            )
        )

    def download_view(self, request, file_id):
        if not self._manager_allowed(request):
            raise PermissionDenied
        document = (
            FileReference.objects.select_related("order")
            .filter(pk=file_id)
            .first()
        )
        if document is None:
            raise Http404
        try:
            content = load_authorized_document(document)
        except DocumentUnavailable:
            raise Http404 from None
        ManagerAction.objects.create(
            manager=request.user,
            target_type="file_reference",
            target_id=str(document.pk),
            operation="download_retained_document",
            correlation_key=uuid4().hex,
            after={
                "order_reference": document.order.reference,
                "version": document.version,
                "purpose": document.purpose,
            },
        )
        return FileResponse(
            BytesIO(content),
            as_attachment=True,
            filename=f"retained-{document.version}-{document.purpose or 'file'}",
            content_type="application/octet-stream",
        )

    def retry_view(self, request, deletion_id):
        if not self._manager_allowed(request):
            raise PermissionDenied
        if request.method != "POST":
            return redirect(
                reverse(
                    "admin:orders_retentionreview_changelist",
                    current_app=self.admin_site.name,
                )
            )
        from outbox import clock

        correlation_key = request.POST.get("correlation_key", "").strip()
        reason = request.POST.get("reason", "").strip()
        try:
            retry_deletion_cleanup(
                deletion_id,
                actor=request.user,
                correlation_key=correlation_key,
                reason=reason,
                now=clock.now(),
            )
        except RetentionNotFound:
            raise Http404
        except RetentionUnauthorized:
            raise PermissionDenied
        except RetentionConflict as exc:
            return self._render_retention(
                request,
                status=409,
                error=f"Cleanup retry was rejected: {exc.reason}.",
            )
        except DatabaseError:
            return self._render_retention(
                request,
                status=503,
                error=(
                    "Cleanup retry could not be saved with its audit entry. "
                    "Retry the same action."
                ),
            )
        messages.success(request, "Deletion cleanup retried.")
        return redirect(
            reverse(
                "admin:orders_retentionreview_changelist",
                current_app=self.admin_site.name,
            )
        )

    def changelist_view(self, request, extra_context=None):
        if not self._manager_allowed(request):
            raise PermissionDenied
        return self._render_retention(request)

    def run_review_view(self, request):
        if not self._manager_allowed(request):
            raise PermissionDenied
        if request.method != "POST":
            return redirect(
                reverse(
                    "admin:orders_retentionreview_changelist",
                    current_app=self.admin_site.name,
                )
            )
        from outbox import clock

        correlation_key = request.POST.get("correlation_key", "").strip()
        reason = request.POST.get("reason", "").strip()
        try:
            review_retention(
                actor=request.user,
                now=clock.now(),
                force=True,
                correlation_key=correlation_key or None,
                reason=reason,
            )
        except RetentionConflict as exc:
            return self._render_retention(
                request,
                status=409,
                error=f"Retention review was rejected: {exc.reason}.",
            )
        except DatabaseError:
            return self._render_retention(
                request,
                status=503,
                error=(
                    "Retention review could not be saved with its audit entry. "
                    "Retry the same action."
                ),
            )
        messages.success(request, "Retention reviewed.")
        return redirect(
            reverse(
                "admin:orders_retentionreview_changelist",
                current_app=self.admin_site.name,
            )
        )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(SyntheticDataConsent)
class SyntheticDataConsentAdmin(ModelAdmin):
    actions = None
    list_display = (
        "order_reference",
        "customer_identity",
        "wording_version",
        "accepted_at",
    )
    fields = (
        "order_reference",
        "customer_identity",
        "wording",
        "wording_version",
        "accepted_at",
    )
    readonly_fields = fields
    search_fields = ("order__reference", "customer__telegram_id", "wording")

    @admin.display(description="Order")
    def order_reference(self, obj):
        return obj.order.reference

    @admin.display(description="Customer")
    def customer_identity(self, obj):
        return f"{obj.customer.telegram_id} - {obj.customer.display_name}"

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
