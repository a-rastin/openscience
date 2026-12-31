from django.contrib import admin
from django.utils.html import format_html
from unfold.admin import ModelAdmin

from outbox.models import OutboxWork, RefundPortion
from outbox.refunds import refund_progress


def _portion_source(portion):
    if portion.wallet_allocation_id:
        return "wallet_allocation"
    if portion.payment_receipt_id:
        return "telegram_receipt"
    return "telegram_charge"


def _portion_evidence_text(portion):
    evidence = portion.evidence if isinstance(portion.evidence, dict) else {}
    parts = [str(evidence.get("state") or "")]
    if evidence.get("ledger_entry_id") is not None:
        parts.append(f"ledger_entry_id={evidence['ledger_entry_id']}")
    if evidence.get("reason"):
        parts.append(str(evidence["reason"]))
    return " ".join(part for part in parts if part)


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
        status = (
            "restored"
            if portion.status == "completed"
            and portion.wallet_allocation_id
            else portion.status
        )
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

    @admin.display(description="Target")
    def target(self, obj):
        payload = obj.payload if isinstance(obj.payload, dict) else {}
        return (
            payload.get("order_reference")
            or payload.get("reference")
            or "-"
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
