from contextlib import ExitStack
from pathlib import Path
from uuid import uuid4

from django.conf import settings
from django.contrib import admin
from django.core.exceptions import PermissionDenied
from django.http import FileResponse, Http404
from django.urls import path, reverse
from django.utils.decorators import method_decorator
from django.utils.html import format_html, format_html_join
from django.views.decorators.http import require_GET
from unfold.admin import ModelAdmin

from audit.models import ManagerAction
from orders.intake import STEP_DEFS
from orders.models import FileReference, IntakeAnswer, Order, SyntheticDataConsent
from payments.models import PaymentAttempt

SOURCE_ANSWER_PURPOSES = {
    field: field for field, definition in STEP_DEFS.items() if definition["kind"] == "file"
} | {"comments_file": "comments"}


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
    list_display = ("reference", "title", "customer", "offering", "version")
    fields = (
        *list_display,
        "researcher_name", "degree", "intake_answers", "source_documents",
        "consent_evidence", "selected_quote", "deposit_funding",
    )
    readonly_fields = fields
    search_fields = ("reference", "title")
    list_select_related = ("customer",)

    def get_queryset(self, request):
        return super().get_queryset(request).filter(state="awaiting_review")

    def get_urls(self):
        return [
            path(
                "<int:order_id>/documents/<int:document_id>/",
                self.admin_site.admin_view(self.download_document),
                name="orders_order_download_document",
            ),
            *super().get_urls(),
        ]

    @admin.display(description="Intake answers")
    def intake_answers(self, obj):
        answers = (
            IntakeAnswer.objects.filter(draft__order=obj)
            .exclude(field__in=("title", "consent", *SOURCE_ANSWER_PURPOSES))
            .order_by("id")
            .values_list("field", "value")
        )
        items = format_html_join(
            "", "<li><strong>{}</strong> {}</li>",
            ((field.replace("_", " ").capitalize(), value) for field, value in answers),
        )
        return format_html("<ul>{}</ul>", items) if items else None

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
        if obj.offering != "thesis":
            return None
        consent = getattr(obj, "synthetic_data_consent", None)
        if consent is None or consent.customer_id != obj.customer_id:
            return None
        if IntakeAnswer.objects.filter(
            draft__order=obj, field__in=("findings", "data"), value="yes",
        ).exists():
            return None
        return format_html(
            '<p>{}</p><p>Version {} · {} - {} · <time datetime="{}">{}</time></p>',
            consent.wording,
            consent.wording_version,
            obj.customer.telegram_id,
            obj.customer.display_name,
            consent.accepted_at.isoformat(),
            consent.accepted_at.isoformat(),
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
                operation="download_order_document",
                correlation_key=uuid4().hex,
                after={"order_reference": order.reference},
            )
            response = FileResponse(
                content,
                as_attachment=True,
                filename=document.purpose.replace("_", "-"),
                content_type="application/octet-stream",
            )
            stack.pop_all()  # FileResponse closes the stream.
            return response

    @admin.display(description="Selected Quote")
    def selected_quote(self, obj):
        quote = getattr(obj, "quote", None)
        if quote is not None:
            days = "day" if quote.duration == 1 else "days"
            return f"{quote.option.title()} · {quote.total} Stars · {quote.duration} {days}"

    @admin.display(description="Deposit funding")
    def deposit_funding(self, obj):
        funding = PaymentAttempt.objects.filter(
            obligation__quote__order=obj,
            obligation__kind="deposit",
            obligation__status="paid",
            customer_id=obj.customer_id,
            status="settled",
        ).values_list("obligation__amount", "credit_applied", "external_amount").first()
        if funding is not None:
            amount, credit, stars = funding
            return f"{amount} Stars · {credit} Wallet credits · {stars} external Stars"

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(SyntheticDataConsent)
class SyntheticDataConsentAdmin(ModelAdmin):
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
