from django.db.models import F, Value

from outbox.models import RefundPortion
from payments.models import PaymentReceipt


def external_stars(start, stop):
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
    entries = (
        receipts.values_list(*fields, named=True)
        .union(refunds.values_list(*fields), all=True)
        .order_by("id", "kind")
    )
    receipt_entries = []
    refund_entries = []
    for entry in entries:
        if entry.kind == "receipt":
            receipt_entries.append(entry)
        else:
            refund_entries.append(entry)
    gross = sum(entry.stars for entry in receipt_entries)
    deductions = sum(entry.stars for entry in refund_entries)
    return {
        "gross_stars": gross,
        "refund_stars": deductions,
        "net_stars": gross + deductions,
        "receipt_entries": receipt_entries,
        "refund_entries": refund_entries,
    }
