from collections import defaultdict

from django.db.models import Prefetch

from audit.models import ManagerAction
from quotes.models import Quote
from wallet.models import WalletGrant, WalletLedgerEntry


def check_quotes():
    result = {"checked": 0, "exceptions": []}
    for quote in Quote.objects.order_by("id").prefetch_related("obligations").iterator(chunk_size=500):
        result["checked"] += 1
        half, remainder = divmod(quote.total, 2)
        amounts = {obligation.kind: obligation.amount for obligation in quote.obligations.all()}
        if amounts != {"deposit": half + remainder, "final_payment": half}:
            result["exceptions"].append({"quote_id": quote.pk, "issue": "quote_split_mismatch"})
    return result


def check_wallet():
    actual = defaultdict(int)
    expected = defaultdict(int)
    held = defaultdict(int)
    mismatches = set()
    audit_exceptions = []

    # Manager adjustment audit records independently account for both grants and
    # deductions or compensations on existing grants.
    adjustments = ManagerAction.objects.filter(target_type="customer", operation="adjust_wallet")
    for action in adjustments.iterator():
        try:
            expected[int(action.target_id)] += action.after["available"] - action.before["available"]
        except (KeyError, TypeError, ValueError):
            audit_exceptions.append({"manager_action_id": action.pk, "issue": "wallet_adjustment_unverifiable"})

    grants = WalletGrant.objects.prefetch_related(
        "allocations", Prefetch("ledger_entries", queryset=WalletLedgerEntry.objects.order_by("id")),
    )
    for grant in grants.iterator(chunk_size=500):
        customer_id = grant.customer_id
        if not grant.source_reference.startswith("manager-adjustment:"):
            expected[customer_id] += grant.amount
        entries = list(grant.ledger_entries.all())
        if not entries or entries[0].allocation_id is not None or entries[0].amount != grant.amount:
            mismatches.add(customer_id)

        by_allocation = defaultdict(list)
        for entry in entries:
            actual[entry.customer_id] += entry.amount
            if entry.customer_id != customer_id:
                mismatches.update((entry.customer_id, customer_id))
            if entry.allocation_id is not None:
                by_allocation[entry.allocation_id].append(entry.amount)

        for allocation in grant.allocations.all():
            amounts = sorted(by_allocation.pop(allocation.pk, []))
            if allocation.status == "spent":
                debit = -allocation.amount
                reversed_spend = any(amount > 0 for amount in amounts)
                expected[customer_id] += 0 if reversed_spend else debit
                if amounts != ([debit, allocation.amount] if reversed_spend else [debit]):
                    mismatches.add(customer_id)
            elif amounts:
                mismatches.add(customer_id)
            if allocation.status == "allocated":
                held[customer_id] += allocation.amount
        if by_allocation:
            mismatches.add(customer_id)

    customers = actual.keys() | expected.keys() | held.keys() | mismatches
    for customer_id in customers:
        if actual[customer_id] != expected[customer_id] or actual[customer_id] < held[customer_id]:
            mismatches.add(customer_id)

    allocated = sum(held.values())
    return {
        "checked_customers": len(customers),
        "available": sum(actual.values()) - allocated,
        "allocated": allocated,
        "exceptions": [
            *audit_exceptions,
            *({"customer_id": customer_id, "issue": "wallet_balance_mismatch"} for customer_id in sorted(mismatches)),
        ],
    }
