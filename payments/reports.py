from django.db.models import F, Value

from outbox.models import RefundPortion
from payments.models import PaymentReceipt


def external_stars_totals(start, stop):
    receipts = PaymentReceipt.objects.filter(
        currency="XTR", created_at__gte=start, created_at__lt=stop
    ).annotate(stars=F("amount"), kind=Value("receipt"))
    # Completing a portion is its last update, even if its refund work is still open.
    refunds = RefundPortion.objects.filter(
        payment_receipt__currency="XTR",
        wallet_allocation__isnull=True,
        status="completed",
        updated_at__gte=start,
        updated_at__lt=stop,
    ).annotate(stars=-F("amount"), kind=Value("refund"))
    fields = ("id", "kind", "stars")
    # Read both kinds of entries in one database snapshot.
    entries = list(
        receipts.values_list(*fields, named=True).union(
            refunds.values_list(*fields), all=True
        )
    )
    gross = sum(entry.stars for entry in entries if entry.kind == "receipt")
    deductions = sum(entry.stars for entry in entries if entry.kind == "refund")
    return {
        "gross_stars": gross,
        "refund_stars": deductions,
        "net_stars": gross + deductions,
    }
