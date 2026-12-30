import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.conf import settings  # noqa: E402

from access.models import Customer  # noqa: E402
from wallet.models import (  # noqa: E402
    DiscountCode,
    DiscountCodeRedemption,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.redemption import (  # noqa: E402
    ProductionRedemptionAction,
    redeem_discount_code,
)
from wallet.redemptions import redeem_wallet_code  # noqa: E402
from wallet.services import WalletBalance, wallet_balance  # noqa: E402


def _code(name, amount=80):
    discount = DiscountCode.objects.create(code=name, amount=amount)
    return discount


@pytest.mark.django_db
def test_wallet_credit_failure_leaves_code_redeemable_and_retries_bound_to_key(
    monkeypatch,
):
    monkeypatch.setattr(
        settings,
        "WALLET_REDEMPTION_ACTION",
        "wallet.redemption.ProductionRedemptionAction",
    )
    customer = Customer.objects.create(
        telegram_id=95070431, display_name="مشتری 95070431"
    )
    code = _code("RETRY80", 80)
    _code("CHANGED80", 80)
    key = "retry-key-95070431"

    original_save = WalletLedgerEntry.save
    failed = {"value": False}

    def fail_first_ledger_save(self, *args, **kwargs):
        if not failed["value"]:
            failed["value"] = True
            raise RuntimeError("ledger write failed")
        return original_save(self, *args, **kwargs)

    monkeypatch.setattr(WalletLedgerEntry, "save", fail_first_ledger_save)
    first = redeem_discount_code(customer, code.code, idempotency_key=key)
    assert first.status == "uncertain"
    assert DiscountCodeRedemption.objects.count() == 0
    assert WalletGrant.objects.count() == 0
    assert WalletLedgerEntry.objects.count() == 0
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=0)

    monkeypatch.undo()
    monkeypatch.setattr(
        settings,
        "WALLET_REDEMPTION_ACTION",
        "wallet.redemption.ProductionRedemptionAction",
    )
    confirmed = redeem_discount_code(customer, code.code, idempotency_key=key)
    assert confirmed.status == "confirmed"
    assert confirmed.credit == 80
    assert "80" in confirmed.message
    redemption = DiscountCodeRedemption.objects.get(discount_code=code)
    assert redemption.idempotency_key == key
    assert redemption.grant.amount == 80
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer).values_list(
            "amount", flat=True
        )
    ) == [80]

    replay = redeem_discount_code(customer, code.code, idempotency_key=key)
    assert replay == confirmed
    assert DiscountCodeRedemption.objects.count() == 1
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1

    changed = redeem_discount_code(customer, "CHANGED80", idempotency_key=key)
    assert changed.status == "rejected"
    assert changed.credit == 0
    assert changed.code == "CHANGED80"
    assert DiscountCodeRedemption.objects.count() == 1
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1

    fresh = redeem_discount_code(customer, code.code, idempotency_key="fresh-key")
    assert fresh.status == "rejected"
    assert fresh.credit == 0
    assert DiscountCodeRedemption.objects.count() == 1
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1


@pytest.mark.django_db
def test_uncertain_wallet_result_retries_with_same_key_to_the_committed_result(
    monkeypatch,
):
    monkeypatch.setattr(
        settings,
        "WALLET_REDEMPTION_ACTION",
        "wallet.redemption.ProductionRedemptionAction",
    )
    customer = Customer.objects.create(
        telegram_id=95070432, display_name="مشتری 95070432"
    )
    code = _code("COMMIT40", 40)
    retry_key = "wallet-commit-key-95070432"
    original = ProductionRedemptionAction.redeem
    failed = {"value": False}

    def fail_once_after_commit(self, customer, code, *, idempotency_key):
        outcome = original(
            self, customer, code, idempotency_key=idempotency_key
        )
        if not failed["value"]:
            failed["value"] = True
            raise RuntimeError("response lost after commit")
        return outcome

    monkeypatch.setattr(
        ProductionRedemptionAction, "redeem", fail_once_after_commit
    )
    body, status = redeem_wallet_code(
        customer, code.code, retry_key=retry_key
    )
    assert status == 409
    assert body["reason"] == "discount_redemption_uncertain"
    assert DiscountCodeRedemption.objects.get(discount_code=code)
    assert wallet_balance(customer) == WalletBalance(available=40, allocated=0)

    retried, retry_status = redeem_wallet_code(
        customer, code.code, retry_key=retry_key
    )
    assert retry_status == 200
    assert retried["redemption"] == {
        "status": "confirmed",
        "code": "COMMIT40",
        "credit": 40,
        "message": "کد تخفیف پذیرفته شد و 40 استار به کیف پول شما اضافه شد.",
    }
    assert retried["balance"] == {"available": 40, "allocated": 0}
    assert DiscountCodeRedemption.objects.count() == 1
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1
