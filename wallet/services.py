from dataclasses import dataclass

from django.db import IntegrityError, transaction
from django.db.models import Sum

from access.models import Customer
from audit.models import ManagerAction
from audit.redaction import redact_reason
from catalog.models import Offering
from wallet.models import (
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
    WalletReservation,
)


@dataclass(frozen=True)
class WalletBalance:
    available: int
    allocated: int


@dataclass(frozen=True)
class ReservationAllocation:
    grant_id: int
    amount: int


@dataclass(frozen=True)
class CreditReservation:
    attempt_reference: str
    allocations: tuple[ReservationAllocation, ...]
    credit_applied: int
    stars_due: int


@dataclass(frozen=True)
class CreditRelease:
    attempt_reference: str
    released: int
    balance: WalletBalance


@dataclass(frozen=True)
class CreditSpend:
    attempt_reference: str
    spent: int
    balance: WalletBalance


@dataclass(frozen=True)
class CreditReversal:
    attempt_reference: str
    reversed: int
    balance: WalletBalance


@dataclass(frozen=True)
class AllocationReversal:
    allocation_id: int
    reversed: int
    ledger_entry_id: int
    balance: WalletBalance


class InvalidGrant(ValueError):
    pass


class GrantConflict(ValueError):
    pass


class InvalidAdjustment(ValueError):
    pass


class AdjustmentConflict(ValueError):
    pass


class AdjustmentStale(Exception):
    def __init__(self, customer):
        self.customer = customer
        super().__init__("wallet changed since it was last read")


class InsufficientCredit(ValueError):
    pass


class InvalidReservation(ValueError):
    pass


class ReservationConflict(ValueError):
    pass


class AllocationConflict(ValueError):
    pass


def _validate_reason(reason):
    if not isinstance(reason, str) or not reason.strip() or len(reason) > 1000:
        raise InvalidAdjustment("reason must be a non-empty string")
    return reason.strip()


def _adjustment_matches(
    existing, customer, amount, reason, actor, expected_version
):
    return (
        existing.manager_id == actor.pk
        and existing.target_type == "customer"
        and existing.target_id == str(customer.pk)
        and existing.operation == "adjust_wallet"
        and existing.reason == reason
        and existing.before.get("wallet_version") == expected_version
        and existing.before.get("allocated") == existing.after.get("allocated")
        and existing.after.get("available", 0)
        - existing.before.get("available", 0)
        == amount
    )


def adjust_wallet(
    customer,
    amount,
    *,
    reason,
    actor,
    correlation_key,
    expected_version,
):
    reason = _validate_reason(reason)
    reason = redact_reason(reason)
    if (
        isinstance(amount, bool)
        or not isinstance(amount, int)
        or amount == 0
    ):
        raise InvalidAdjustment("amount must be a nonzero whole number of Stars")
    if (
        isinstance(expected_version, bool)
        or not isinstance(expected_version, int)
        or expected_version < 0
    ):
        raise InvalidAdjustment("expected_version must be a whole number")
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise InvalidAdjustment("correlation_key must be a non-empty string")
    try:
        with transaction.atomic():
            locked = Customer.objects.select_for_update().get(pk=customer.pk)
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing is not None:
                if not _adjustment_matches(
                    existing,
                    locked,
                    amount,
                    reason,
                    actor,
                    expected_version,
                ):
                    raise AdjustmentConflict(
                        "correlation_key already belongs to a different adjustment"
                    )
                return WalletBalance(
                    available=existing.after["available"],
                    allocated=existing.after["allocated"],
                )
            if locked.wallet_version != expected_version:
                raise AdjustmentStale(locked)
            before_balance = wallet_balance(locked)
            before = {
                "available": before_balance.available,
                "allocated": before_balance.allocated,
                "wallet_version": locked.wallet_version,
            }
            if amount > 0:
                remaining_credit = amount
                grants = WalletGrant.objects.select_for_update().filter(
                    customer=locked
                ).order_by("created_at", "id")
                for grant in grants:
                    credited = (
                        WalletLedgerEntry.objects.filter(
                            grant=grant, allocation__isnull=True
                        ).aggregate(total=Sum("amount"))["total"]
                        or 0
                    )
                    outstanding_debit = grant.amount - credited
                    if outstanding_debit <= 0:
                        continue
                    take = min(remaining_credit, outstanding_debit)
                    WalletLedgerEntry.objects.create(
                        customer=locked,
                        grant=grant,
                        amount=take,
                    )
                    remaining_credit -= take
                    if remaining_credit == 0:
                        break
                if remaining_credit > 0:
                    grant = WalletGrant.objects.create(
                        customer=locked,
                        source_reference=f"manager-adjustment:{correlation_key}",
                        amount=remaining_credit,
                        offering_scope=[],
                    )
                    WalletLedgerEntry.objects.create(
                        customer=locked,
                        grant=grant,
                        amount=remaining_credit,
                    )
            else:
                debit = -amount
                if before_balance.available < debit:
                    raise InsufficientCredit(
                        "deduction exceeds available unallocated credit"
                    )
                remaining_debit = debit
                grants = WalletGrant.objects.select_for_update().filter(
                    customer=locked
                ).order_by("created_at", "id")
                for grant in grants:
                    credited = (
                        WalletLedgerEntry.objects.filter(grant=grant).aggregate(
                            total=Sum("amount")
                        )["total"]
                        or 0
                    )
                    allocated = (
                        WalletAllocation.objects.filter(
                            grant=grant, status="allocated"
                        ).aggregate(total=Sum("amount"))["total"]
                        or 0
                    )
                    unallocated = credited - allocated
                    if unallocated <= 0:
                        continue
                    take = min(remaining_debit, unallocated)
                    WalletLedgerEntry.objects.create(
                        customer=locked,
                        grant=grant,
                        amount=-take,
                    )
                    remaining_debit -= take
                    if remaining_debit == 0:
                        break
                if remaining_debit:
                    raise InsufficientCredit(
                        "deduction exceeds available unallocated credit"
                    )
            locked.wallet_version += 1
            locked.save(update_fields=["wallet_version"])
            after_balance = wallet_balance(locked)
            after = {
                "available": after_balance.available,
                "allocated": after_balance.allocated,
                "wallet_version": locked.wallet_version,
            }
            ManagerAction.objects.create(
                manager=actor,
                target_type="customer",
                target_id=str(locked.pk),
                operation="adjust_wallet",
                correlation_key=correlation_key,
                reason=reason,
                before=before,
                after=after,
            )
            return after_balance
    except IntegrityError:
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is None:
            raise
        if not _adjustment_matches(
            existing, customer, amount, reason, actor, expected_version
        ):
            raise AdjustmentConflict(
                "correlation_key already belongs to a different adjustment"
            )
        return WalletBalance(
            available=existing.after["available"],
            allocated=existing.after["allocated"],
        )


def _validate_amount(amount):
    if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
        raise InvalidGrant("amount must be a positive whole number of Stars")
    return amount


def _validate_source_reference(source_reference):
    if (
        not isinstance(source_reference, str)
        or not source_reference.strip()
        or len(source_reference) > 255
    ):
        raise InvalidGrant("source_reference must be a non-empty string")
    return source_reference


def _normalize_offering_scope(offering_scope):
    if offering_scope is None:
        return []
    if isinstance(offering_scope, str) or not isinstance(
        offering_scope, (list, tuple, set)
    ):
        raise InvalidGrant("offering_scope must be a collection of offerings")
    keys = []
    for item in offering_scope:
        key = item.key if hasattr(item, "key") else item
        if not isinstance(key, str) or not key:
            raise InvalidGrant("offering_scope must contain offering keys")
        keys.append(key)
    keys = sorted(set(keys))
    if keys:
        known = set(
            Offering.objects.filter(key__in=keys).values_list("key", flat=True)
        )
        if known != set(keys):
            raise InvalidGrant("offering_scope contains an unknown offering")
    return keys


def _grant_matches(grant, customer, amount, source_reference, offering_scope):
    return (
        grant.customer_id == customer.pk
        and grant.amount == amount
        and grant.source_reference == source_reference
        and grant.offering_scope == offering_scope
    )


def grant_credit(
    customer, amount, *, source_reference, offering_scope=None
):
    amount = _validate_amount(amount)
    source_reference = _validate_source_reference(source_reference)
    offering_scope = _normalize_offering_scope(offering_scope)
    try:
        with transaction.atomic():
            Customer.objects.select_for_update().get(pk=customer.pk)
            existing = WalletGrant.objects.filter(
                source_reference=source_reference
            ).first()
            if existing is not None:
                if not _grant_matches(
                    existing,
                    customer,
                    amount,
                    source_reference,
                    offering_scope,
                ):
                    raise GrantConflict(
                        "source_reference already belongs to a different grant"
                    )
                return existing
            grant = WalletGrant.objects.create(
                customer=customer,
                source_reference=source_reference,
                amount=amount,
                offering_scope=offering_scope,
            )
            WalletLedgerEntry.objects.create(
                customer=customer,
                grant=grant,
                amount=amount,
            )
            return grant
    except IntegrityError:
        existing = WalletGrant.objects.filter(
            source_reference=source_reference
        ).first()
        if existing is not None and _grant_matches(
            existing, customer, amount, source_reference, offering_scope
        ):
            return existing
        raise


def wallet_balance(customer):
    credited = (
        WalletLedgerEntry.objects.filter(customer=customer).aggregate(
            total=Sum("amount")
        )["total"]
        or 0
    )
    allocated = (
        WalletAllocation.objects.filter(
            grant__customer=customer, status="allocated"
        ).aggregate(total=Sum("amount"))["total"]
        or 0
    )
    return WalletBalance(available=credited - allocated, allocated=allocated)


def _validate_attempt_reference(attempt_reference):
    if (
        not isinstance(attempt_reference, str)
        or not attempt_reference.strip()
        or len(attempt_reference) > 255
    ):
        raise InvalidReservation("attempt_reference must be a non-empty string")
    return attempt_reference


def _validate_offering(offering):
    key = offering.key if hasattr(offering, "key") else offering
    if not isinstance(key, str) or not key or not Offering.objects.filter(
        key=key
    ).exists():
        raise InvalidReservation("offering must be a known offering")
    return key


def _validate_installment(kind, amount_due):
    if kind not in {"deposit", "final_payment"}:
        raise InvalidReservation("Wallet credit applies only to installments")
    if (
        isinstance(amount_due, bool)
        or not isinstance(amount_due, int)
        or amount_due <= 0
    ):
        raise InvalidReservation("amount_due must be a positive whole number of Stars")
    return amount_due


def _reservation_result(reservation):
    allocations = tuple(
        ReservationAllocation(grant_id=row.grant_id, amount=row.amount)
        for row in WalletAllocation.objects.filter(
            grant__customer_id=reservation.customer_id,
            attempt_reference=reservation.attempt_reference,
        ).order_by("id")
    )
    return CreditReservation(
        attempt_reference=reservation.attempt_reference,
        allocations=allocations,
        credit_applied=reservation.amount_due - reservation.stars_due,
        stars_due=reservation.stars_due,
    )


def _reservation_matches(existing, customer, kind, offering, amount_due):
    return (
        existing.customer_id == customer.pk
        and existing.kind == kind
        and existing.offering == offering
        and existing.amount_due == amount_due
    )


def reserve_installment_credit(
    customer, attempt_reference, *, kind, offering, amount_due
):
    attempt_reference = _validate_attempt_reference(attempt_reference)
    kind = kind if isinstance(kind, str) else ""
    offering = _validate_offering(offering)
    amount_due = _validate_installment(kind, amount_due)
    try:
        with transaction.atomic():
            locked = Customer.objects.select_for_update().get(pk=customer.pk)
            existing = (
                WalletReservation.objects.select_for_update()
                .filter(attempt_reference=attempt_reference)
                .first()
            )
            if existing is not None:
                if not _reservation_matches(
                    existing, locked, kind, offering, amount_due
                ):
                    raise ReservationConflict(
                        "attempt_reference already belongs to a different installment"
                    )
                return _reservation_result(existing)
            grants = list(
                WalletGrant.objects.select_for_update()
                .filter(customer=locked)
                .order_by("id")
            )
            credited = {
                row["grant_id"]: row["total"]
                for row in WalletLedgerEntry.objects.filter(customer=locked)
                .values("grant_id")
                .annotate(total=Sum("amount"))
            }
            held = {
                row["grant_id"]: row["total"]
                for row in WalletAllocation.objects.filter(
                    grant__customer=locked, status="allocated"
                )
                .values("grant_id")
                .annotate(total=Sum("amount"))
            }
            shop_size = Offering.objects.count()
            candidates = []
            for grant in grants:
                scope = grant.offering_scope or []
                if scope and offering not in scope:
                    continue
                available = credited.get(grant.pk, 0) - held.get(grant.pk, 0)
                if available <= 0:
                    continue
                scope_size = len(scope) if scope else shop_size
                candidates.append(
                    (scope_size, grant.created_at, grant.pk, grant, available)
                )
            candidates.sort(key=lambda item: item[:3])
            remaining = amount_due
            for _size, _created, _id, grant, available in candidates:
                if remaining == 0:
                    break
                take = min(remaining, available)
                WalletAllocation.objects.create(
                    grant=grant,
                    attempt_reference=attempt_reference,
                    amount=take,
                    status="allocated",
                )
                remaining -= take
            reservation = WalletReservation.objects.create(
                customer=locked,
                attempt_reference=attempt_reference,
                kind=kind,
                offering=offering,
                amount_due=amount_due,
                stars_due=remaining,
            )
            return _reservation_result(reservation)
    except IntegrityError:
        existing = WalletReservation.objects.filter(
            attempt_reference=attempt_reference
        ).first()
        if existing is None:
            raise
        if not _reservation_matches(
            existing, customer, kind, offering, amount_due
        ):
            raise ReservationConflict(
                "attempt_reference already belongs to a different installment"
            )
        return _reservation_result(existing)


def release_installment_credit(customer, attempt_reference):
    attempt_reference = _validate_attempt_reference(attempt_reference)
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        reservation = (
            WalletReservation.objects.select_for_update()
            .filter(attempt_reference=attempt_reference)
            .first()
        )
        if reservation is None:
            raise InvalidReservation("reservation not found")
        if reservation.customer_id != locked.pk:
            raise ReservationConflict(
                "attempt_reference belongs to a different customer"
            )
        allocations = list(
            WalletAllocation.objects.select_for_update().filter(
                grant__customer=locked,
                attempt_reference=attempt_reference,
                status="allocated",
            )
        )
        released = sum(allocation.amount for allocation in allocations)
        WalletAllocation.objects.filter(
            pk__in=[allocation.pk for allocation in allocations]
        ).update(status="released")
        return CreditRelease(
            attempt_reference=attempt_reference,
            released=released,
            balance=wallet_balance(locked),
        )


def spend_installment_credit(customer, attempt_reference, *, retry_key):
    attempt_reference = _validate_attempt_reference(attempt_reference)
    if (
        not isinstance(retry_key, str)
        or not retry_key
        or len(retry_key) > 255
    ):
        raise InvalidReservation("retry_key must be a non-empty string")
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        reservation = (
            WalletReservation.objects.select_for_update()
            .filter(attempt_reference=attempt_reference)
            .first()
        )
        if reservation is None:
            raise InvalidReservation("reservation not found")
        if reservation.customer_id != locked.pk:
            raise ReservationConflict(
                "attempt_reference belongs to a different customer"
            )
        allocations = list(
            WalletAllocation.objects.select_for_update()
            .filter(
                grant__customer=locked,
                attempt_reference=attempt_reference,
            )
            .order_by("id")
        )
        if allocations and all(
            allocation.status == "spent" for allocation in allocations
        ):
            return CreditSpend(
                attempt_reference=attempt_reference,
                spent=0,
                balance=wallet_balance(locked),
            )
        if any(allocation.status != "allocated" for allocation in allocations):
            raise AllocationConflict("allocation is not spendable")
        spent = 0
        for allocation in allocations:
            WalletLedgerEntry.objects.create(
                customer=locked,
                grant_id=allocation.grant_id,
                allocation=allocation,
                amount=-allocation.amount,
            )
            spent += allocation.amount
        WalletAllocation.objects.filter(
            pk__in=[allocation.pk for allocation in allocations]
        ).update(status="spent")
        return CreditSpend(
            attempt_reference=attempt_reference,
            spent=spent,
            balance=wallet_balance(locked),
        )


def reverse_installment_credit(customer, attempt_reference, *, retry_key):
    attempt_reference = _validate_attempt_reference(attempt_reference)
    if (
        not isinstance(retry_key, str)
        or not retry_key
        or len(retry_key) > 255
    ):
        raise InvalidReservation("retry_key must be a non-empty string")
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        reservation = (
            WalletReservation.objects.select_for_update()
            .filter(attempt_reference=attempt_reference)
            .first()
        )
        if reservation is None:
            raise InvalidReservation("reservation not found")
        if reservation.customer_id != locked.pk:
            raise ReservationConflict(
                "attempt_reference belongs to a different customer"
            )
        allocations = list(
            WalletAllocation.objects.select_for_update()
            .filter(
                grant__customer=locked,
                attempt_reference=attempt_reference,
            )
            .order_by("id")
        )
        if any(allocation.status != "spent" for allocation in allocations):
            raise AllocationConflict("cannot reverse unspent allocation")
        reversed_allocations = set(
            WalletLedgerEntry.objects.filter(
                customer=locked,
                allocation_id__in=[allocation.pk for allocation in allocations],
                amount__gt=0,
            ).values_list("allocation_id", flat=True)
        )
        reversed_total = 0
        for allocation in allocations:
            if allocation.pk in reversed_allocations:
                continue
            WalletLedgerEntry.objects.create(
                customer=locked,
                grant_id=allocation.grant_id,
                allocation=allocation,
                amount=allocation.amount,
            )
            reversed_total += allocation.amount
        return CreditReversal(
            attempt_reference=attempt_reference,
            reversed=reversed_total,
            balance=wallet_balance(locked),
        )


def reverse_allocation_credit(customer, allocation_id, *, retry_key):
    if (
        not isinstance(retry_key, str)
        or not retry_key
        or len(retry_key) > 255
    ):
        raise InvalidReservation("retry_key must be a non-empty string")
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        allocation = (
            WalletAllocation.objects.select_for_update()
            .select_related("grant")
            .filter(pk=allocation_id)
            .first()
        )
        if allocation is None:
            raise InvalidReservation("allocation not found")
        if allocation.grant.customer_id != locked.pk:
            raise AllocationConflict(
                "allocation belongs to a different customer"
            )
        if allocation.status != "spent":
            raise AllocationConflict("cannot reverse unspent allocation")
        existing = WalletLedgerEntry.objects.filter(
            customer=locked,
            allocation=allocation,
            amount__gt=0,
        ).first()
        if existing is not None:
            return AllocationReversal(
                allocation_id=allocation.pk,
                reversed=0,
                ledger_entry_id=existing.pk,
                balance=wallet_balance(locked),
            )
        entry = WalletLedgerEntry.objects.create(
            customer=locked,
            grant_id=allocation.grant_id,
            allocation=allocation,
            amount=allocation.amount,
        )
        return AllocationReversal(
            allocation_id=allocation.pk,
            reversed=allocation.amount,
            ledger_entry_id=entry.pk,
            balance=wallet_balance(locked),
        )


def wallet_view(customer):
    balance = wallet_balance(customer)
    message = "\n".join(
        [
            "کیف پول",
            f"موجودی قابل استفاده: {balance.available} استار",
            f"موجودی تخصیص‌یافته: {balance.allocated} استار",
            "اعتبار کیف پول فقط در اوپن ساینس قابل استفاده است و قابل برداشت نیست.",
        ]
    )
    return {
        "view": "wallet",
        "message": message,
        "balance": {
            "available": balance.available,
            "allocated": balance.allocated,
        },
        "buttons": [
            {"text": "اعمال کد تخفیف", "action": "wallet:redeem"},
            {"text": "شارژ کیف پول", "action": "wallet:top_up"},
        ],
    }
