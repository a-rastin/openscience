import logging
from contextlib import ExitStack
from pathlib import Path
from uuid import uuid4

from django.conf import settings
from django.contrib import admin, messages
from django.contrib.auth import get_permission_codename
from django.core.exceptions import PermissionDenied
from django.db import DatabaseError
from django.http import FileResponse, Http404
from django.shortcuts import redirect, render
from django.urls import path, reverse
from django.utils.decorators import method_decorator
from django.utils.html import format_html, format_html_join
from django.views.decorators.http import require_GET
from unfold.admin import ModelAdmin

from audit.models import ManagerAction
from orders.models import DeliverySend, DocumentDeletion, FileReference
from orders.services import format_tehran_datetime
from revisions import services as revisions_services
from revisions.models import Revision, RevisionVersion

logger = logging.getLogger(__name__)


@admin.register(Revision)
class RevisionAdmin(ModelAdmin):
    actions = None
    list_display = (
        "reference",
        "order_reference",
        "version",
        "eligibility",
        "fee_status",
        "status",
        "deadline",
    )
    fields = (
        "reference",
        "order_reference",
        "version",
        "status",
        "eligibility",
        "fee_status",
        "submitted_at",
        "current_request",
        "version_history",
        "confirmed_at",
        "deadline",
        "delivery_evidence",
    )
    readonly_fields = fields
    search_fields = ("reference", "order__reference")
    list_select_related = ("order", "order__customer")

    def get_urls(self):
        return [
            path(
                "<int:revision_id>/confirm/",
                self.admin_site.admin_view(self.confirm_view),
                name="revisions_revision_confirm",
            ),
            path(
                "<int:revision_id>/ready/",
                self.admin_site.admin_view(self.mark_ready_view),
                name="revisions_revision_mark_ready",
            ),
            path(
                "<int:revision_id>/documents/<int:document_id>/",
                self.admin_site.admin_view(self.download_document),
                name="revisions_revision_download_document",
            ),
            *super().get_urls(),
        ]

    @admin.display(description="Order")
    def order_reference(self, obj):
        return obj.order.reference

    @admin.display(description="Fee status")
    def fee_status(self, obj):
        if obj.eligibility == "free" or obj.fee == 0:
            return "Free · 0 Stars"
        if obj.fee_settled_at is not None:
            return f"{obj.fee} Stars settled"
        return f"{obj.fee} Stars unpaid"

    @admin.display(description="Revision deadline")
    def deadline(self, obj):
        if obj.due_at is None:
            return "-"
        return format_tehran_datetime(obj.due_at)

    @admin.display(description="Delivery evidence")
    def delivery_evidence(self, obj):
        send = (
            DeliverySend.objects.filter(
                order=obj.order,
                file_reference__revision=obj,
            )
            .order_by("-id")
            .first()
        )
        if send is None:
            return "-"
        return (
            f"v{send.version} · message {send.message_id} · "
            f"{format_tehran_datetime(send.sent_at)} · "
            f"recipient {send.recipient_telegram_id}"
        )

    def _document_url(self, revision, document):
        url = reverse(
            "admin:revisions_revision_download_document",
            args=[revision.pk, document.pk],
        )
        return format_html('<a href="{}">Open Word document</a>', url)

    def _document_for(self, revision, reference):
        if not reference:
            return None
        return FileReference.objects.filter(
            order=revision.order,
            reference=reference,
            available=True,
        ).exclude(storage_path="").first()

    @admin.display(description="Current request")
    def current_request(self, obj):
        if obj.request_text:
            return format_html("<div>{}</div>", obj.request_text)
        document = self._document_for(obj, obj.document_reference)
        if document is not None:
            return self._document_url(obj, document)
        return "-"

    @admin.display(description="Version history")
    def version_history(self, obj):
        items = []
        for entry in RevisionVersion.objects.filter(revision=obj).order_by(
            "version"
        ):
            if entry.request_text:
                content = format_html("<span>{}</span>", entry.request_text)
            else:
                document = self._document_for(obj, entry.document_reference)
                if document is not None:
                    content = self._document_url(obj, document)
                elif entry.document_reference:
                    content = "Word document"
                else:
                    content = "-"
            items.append(
                format_html(
                    "<li>Version {} · {} · {}</li>",
                    entry.version,
                    format_tehran_datetime(entry.submitted_at),
                    content,
                )
            )
        if not items:
            return "-"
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
                "confirm_url": reverse(
                    "admin:revisions_revision_confirm", args=[obj.pk]
                ),
                "ready_url": (
                    reverse(
                        "admin:revisions_revision_mark_ready", args=[obj.pk]
                    )
                    if obj.status == "confirmed"
                    else None
                ),
            }
        return super().render_change_form(
            request, context, add, change, form_url, obj
        )

    def mark_ready_view(self, request, revision_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        revision = (
            Revision.objects.select_related("order")
            .filter(pk=revision_id)
            .first()
        )
        if revision is None:
            raise Http404

        def render_page(*, status=200, error=None, version=None, key=None):
            return render(
                request,
                "admin/revisions/revision/mark_ready.html",
                {
                    "title": "Mark revised files ready",
                    "revision": revision,
                    "order": revision.order,
                    "expected_version": (
                        version
                        if version is not None
                        else revision.order.version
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
            )
        reason = request.POST.get("reason", "").strip()
        try:
            ready = revisions_services.mark_revision_ready(
                revision.pk,
                reviewed_version=int(version_raw),
                actor=request.user,
                correlation_key=key,
                reason=reason,
            )
        except revisions_services.RevisionReadyUnauthorized:
            raise PermissionDenied
        except revisions_services.RevisionReadyNotFound:
            raise Http404
        except revisions_services.RevisionReadyStale as exc:
            revision = exc.revision
            return render_page(
                status=409,
                error=(
                    "Order changed since review. "
                    f"Latest version is {exc.order.version}."
                ),
                version=exc.order.version,
                key=key,
            )
        except revisions_services.RevisionReadyUnavailable as exc:
            revision = exc.revision
            if exc.reason == "already_delivered":
                error = "Revision is already delivered."
            elif exc.reason == "already_ready":
                error = "Revised files are already marked ready."
            elif exc.reason == "archive_unavailable":
                error = "No available revised delivery archive exists."
            else:
                error = "Revision is not confirmed."
            return render_page(status=409, error=error, key=key)
        except revisions_services.RevisionReadyRetryConflict:
            return render_page(
                status=409,
                error="Retry key belongs to a different readiness action.",
                key=key,
            )
        except DatabaseError:
            logger.error(
                "manager_action_failed operation=mark_revision_ready reason=database_error"
            )
            return render_page(
                status=503,
                error=(
                    "Revised files could not be saved with their audit entry. "
                    "Retry the same action."
                ),
                key=key,
            )
        messages.success(request, "Revised files marked ready.")
        return redirect(
            reverse("admin:revisions_revision_change", args=[ready.pk])
        )

    def confirm_view(self, request, revision_id):
        opts = self.opts
        codename = get_permission_codename("change", opts)
        if not request.user.has_perm(f"{opts.app_label}.{codename}"):
            raise PermissionDenied
        revision = (
            Revision.objects.select_related("order")
            .filter(pk=revision_id)
            .first()
        )
        if revision is None:
            raise Http404
        template = "admin/revisions/revision/confirm_revision.html"

        def render_page(*, status=200, error=None, version=None, key=None):
            return render(
                request,
                template,
                {
                    "title": "Confirm Revision",
                    "revision": revision,
                    "order": revision.order,
                    "fee_status": self.fee_status(revision),
                    "current_request": self.current_request(revision),
                    "version_history": self.version_history(revision),
                    "deadline": self.deadline(revision),
                    "expected_version": (
                        version if version is not None else revision.version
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
                version=revision.version,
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
                version=revision.version,
            )
        reason = request.POST.get("reason", "").strip()
        try:
            confirmed = revisions_services.confirm_revision(
                revision.pk,
                reviewed_version=int(version_raw),
                actor=request.user,
                correlation_key=key,
                reason=reason,
            )
        except revisions_services.RevisionConfirmUnauthorized:
            raise PermissionDenied
        except revisions_services.RevisionConfirmNotFound:
            raise Http404
        except revisions_services.RevisionConfirmStale as exc:
            revision = exc.revision
            return render_page(
                status=409,
                error=(
                    "Revision changed since review. "
                    f"Latest version is {revision.version}."
                ),
                version=revision.version,
                key=key,
            )
        except revisions_services.RevisionConfirmUnavailable as exc:
            revision = exc.revision
            if exc.reason == "revision_fee_unpaid":
                error = "Revision fee is not settled and cannot be confirmed."
            elif exc.reason == "already_confirmed":
                error = "Revision is already confirmed."
            else:
                error = "Revision is not awaiting confirmation."
            return render_page(
                status=409,
                error=error,
                version=revision.version,
                key=key,
            )
        except revisions_services.RevisionConfirmRetryConflict:
            revision = (
                Revision.objects.select_related("order")
                .filter(pk=revision_id)
                .first()
                or revision
            )
            return render_page(
                status=409,
                error="Retry key belongs to a different confirmation.",
                version=revision.version,
                key=key,
            )
        except DatabaseError:
            logger.error(
                "manager_action_failed operation=confirm_revision reason=database_error"
            )
            return render_page(
                status=503,
                error=(
                    "Revision could not be saved with its audit entry. "
                    "Retry the same action."
                ),
                version=revision.version,
                key=key,
            )
        messages.success(request, "Revision confirmed.")
        return redirect(
            reverse("admin:revisions_revision_change", args=[confirmed.pk])
        )

    @method_decorator(require_GET)
    def download_document(self, request, revision_id, document_id):
        if not self.has_view_permission(request):
            raise PermissionDenied
        revision = (
            Revision.objects.select_related("order")
            .filter(pk=revision_id)
            .first()
        )
        if revision is None:
            raise Http404
        document = FileReference.objects.filter(
            pk=document_id, order=revision.order
        ).first()
        allowed_references = {revision.document_reference}
        allowed_references.update(
            RevisionVersion.objects.filter(revision=revision).values_list(
                "document_reference", flat=True
            )
        )
        if (
            document is None
            or not document.reference
            or document.reference not in allowed_references
            or not document.available
            or DocumentDeletion.objects.filter(file_reference=document).exists()
            or not document.storage_path
            or document.revision_id not in (None, revision.pk)
        ):
            raise Http404
        with ExitStack() as stack:
            try:
                root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
                stored = Path(document.storage_path).resolve(strict=True)
                if not stored.is_relative_to(root) or not stored.is_file():
                    raise Http404
                content = stack.enter_context(stored.open("rb"))
            except OSError:
                raise Http404 from None
            ManagerAction.objects.create(
                manager=request.user,
                target_type="file_reference",
                target_id=str(document.pk),
                operation="download_revision_document",
                correlation_key=uuid4().hex,
                after={
                    "order_reference": revision.order.reference,
                    "revision_reference": revision.reference,
                    "version": document.version,
                },
            )
            response = FileResponse(
                content,
                as_attachment=True,
                filename=f"revision-v{document.version}.docx",
                content_type="application/octet-stream",
            )
            stack.pop_all()
            return response

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
