from dataclasses import dataclass

from django.db.models import Sum

from wallet.models import WalletAllocation, WalletLedgerEntry


@dataclass(frozen=True)
class WalletBalance:
    available: int
    allocated: int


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
