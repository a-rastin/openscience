from django.db.models import F, Value

from outbox.models import RefundPortion
from payments.models import PaymentAttempt, PaymentReceipt
from wallet.models import WalletLedgerEntry

PURPOSES = (
    ("deposit", "Deposit"),
    ("final_payment", "Final Payment"),
    ("revision_fee", "Revision fee"),
)
SOURCES = (("wallet", "Wallet credit"), ("external", "External Stars"))


def _settled_entries(start, stop):
    purpose_keys = [key for key, _label in PURPOSES]
    entries = []
    wallet_entries = (
        WalletLedgerEntry.objects.filter(
            allocation__isnull=False,
            created_at__gte=start,
            created_at__lt=stop,
        )
        .exclude(amount=0)
        .select_related("allocation")
        .order_by("id")
    )
    references = {row.allocation.attempt_reference for row in wallet_entries}
    attempt_purposes = dict(
        PaymentAttempt.objects.filter(reference__in=references).values_list(
            "reference", "purpose"
        )
    )
    for row in wallet_entries:
        purpose = attempt_purposes.get(row.allocation.attempt_reference)
        if purpose not in purpose_keys:
            continue
        entries.append(
            {
                "entry_type": "wallet_ledger",
                "id": row.pk,
                "stars": -row.amount,
                "kind": "settlement" if row.amount < 0 else "reversal",
                "purpose": purpose,
                "source": "wallet",
            }
        )
    receipts = PaymentReceipt.objects.filter(
        purpose__in=purpose_keys,
        created_at__gte=start,
        created_at__lt=stop,
    ).order_by("id")
    for row in receipts:
        entries.append(
            {
                "entry_type": "payment_receipt",
                "id": row.pk,
                "stars": row.amount,
                "kind": "settlement",
                "purpose": row.purpose,
                "source": "external",
            }
        )
    portions = list(
        RefundPortion.objects.filter(
            wallet_allocation__isnull=True,
            status="completed",
            updated_at__gte=start,
            updated_at__lt=stop,
        )
        .select_related("payment_receipt")
        .order_by("id")
    )
    missing_charges = {
        portion.telegram_payment_charge_id
        for portion in portions
        if portion.payment_receipt_id is None
        and portion.telegram_payment_charge_id
    }
    charge_purposes = dict(
        PaymentReceipt.objects.filter(
            telegram_payment_charge_id__in=missing_charges
        ).values_list("telegram_payment_charge_id", "purpose")
    )
    for portion in portions:
        if portion.payment_receipt_id is not None:
            purpose = portion.payment_receipt.purpose
        else:
            purpose = charge_purposes.get(
                portion.telegram_payment_charge_id
            )
        if purpose not in purpose_keys:
            continue
        entries.append(
            {
                "entry_type": "refund_portion",
                "id": portion.pk,
                "stars": -portion.amount,
                "kind": "reversal",
                "purpose": purpose,
                "source": "external",
            }
        )
    return entries


def settled_value(start, stop):
    grouped = {
        (purpose, source): []
        for purpose, _label in PURPOSES
        for source, _source_label in SOURCES
    }
    for entry in _settled_entries(start, stop):
        grouped[(entry["purpose"], entry["source"])].append(entry)
    purposes = []
    net_settled = 0
    for purpose, label in PURPOSES:
        sources = []
        purpose_total = 0
        for source, source_label in SOURCES:
            source_entries = grouped[(purpose, source)]
            total = sum(entry["stars"] for entry in source_entries)
            purpose_total += total
            sources.append(
                {
                    "source": source,
                    "label": source_label,
                    "total": total,
                    "entries": source_entries,
                }
            )
        purposes.append(
            {
                "purpose": purpose,
                "label": label,
                "total": purpose_total,
                "sources": sources,
            }
        )
        net_settled += purpose_total
    return {"purposes": purposes, "net_settled": net_settled}


def _ledger_kind(entry):
    if entry.allocation_id is None:
        return "grant" if entry.amount > 0 else "debit"
    return "spend" if entry.amount < 0 else "reversal"


def _grant_source(source_reference):
    sources = (
        ("top-up-receipt:", "top_up", "Top-up"),
        ("discount:", "discount_code", "Discount Code"),
        ("referral-reward:", "referral_reward", "Referral Reward"),
        ("manager-adjustment:", "manager_adjustment", "Manager adjustment"),
    )
    for prefix, source_type, label in sources:
        if source_reference.startswith(prefix):
            return source_type, label
    return "other", "Other"


def wallet_credit(start, stop):
    entries = (
        WalletLedgerEntry.objects.filter(created_at__lt=stop)
        .select_related("grant")
        .order_by("created_at", "id")
    )
    opening_credit = 0
    period_credit = 0
    grants_by_id = {}
    for entry in entries:
        opening = entry.created_at < start
        if opening:
            opening_credit += entry.amount
        else:
            period_credit += entry.amount
        grant = entry.grant
        data = grants_by_id.get(grant.pk)
        if data is None:
            offering_scope = list(grant.offering_scope or [])
            source_type, source_label = _grant_source(grant.source_reference)
            data = {
                "id": grant.pk,
                "source_reference": grant.source_reference,
                "source_type": source_type,
                "source_label": source_label,
                "amount": grant.amount,
                "offering_scope": offering_scope,
                "scope_key": (
                    ",".join(offering_scope) if offering_scope else "shop-wide"
                ),
                "scope_display": (
                    ", ".join(offering_scope) if offering_scope else "Shop-wide"
                ),
                "outstanding": 0,
                "entries": [],
            }
            grants_by_id[grant.pk] = data
        data["entries"].append(
            {
                "id": entry.pk,
                "amount": entry.amount,
                "kind": _ledger_kind(entry),
                "period": "opening" if opening else "range",
            }
        )
        data["outstanding"] += entry.amount
    grants = sorted(grants_by_id.values(), key=lambda grant: grant["id"])
    return {
        "opening_credit": opening_credit,
        "period_credit": period_credit,
        "outstanding_credit": opening_credit + period_credit,
        "grants": grants,
    }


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
