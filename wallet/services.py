from dataclasses import dataclass

from django.db import IntegrityError, transaction
from django.db.models import Sum

from access.models import Customer
from catalog.models import Offering
from wallet.models import WalletAllocation, WalletGrant, WalletLedgerEntry


@dataclass(frozen=True)
class WalletBalance:
    available: int
    allocated: int


class InvalidGrant(ValueError):
    pass


class GrantConflict(ValueError):
    pass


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
    }
