from django.db import models
from django.db.models import Q
from django.db.models.functions import Now, Upper
from django.utils import timezone


DISCOUNT_CODE_UNIQUE_CONSTRAINT = "wallet_discount_code_unique_upper"


class DiscountCode(models.Model):
    code = models.CharField(max_length=64)
    amount = models.PositiveIntegerField()
    offering_scope = models.ManyToManyField(
        "catalog.Offering",
        related_name="discount_codes",
        blank=True,
    )
    deadline = models.DateTimeField(null=True, blank=True)
    version = models.PositiveIntegerField(default=1)
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())
    updated_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            # PostgreSQL's iexact lookup compares uppercased values.
            models.UniqueConstraint(Upper("code"), name=DISCOUNT_CODE_UNIQUE_CONSTRAINT),
            models.CheckConstraint(
                condition=Q(amount__gt=0),
                name="wallet_discount_code_amount_positive",
            ),
        ]

    def __str__(self):
        return self.code


class WalletGrant(models.Model):
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="wallet_grants",
    )
    source_reference = models.CharField(max_length=255, unique=True)
    amount = models.PositiveIntegerField()
    offering_scope = models.JSONField(default=list)
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(amount__gt=0),
                name="wallet_grant_amount_positive",
            ),
        ]


class DiscountCodeRedemption(models.Model):
    discount_code = models.OneToOneField(
        DiscountCode,
        on_delete=models.PROTECT,
        related_name="redemption",
    )
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="discount_code_redemptions",
    )
    grant = models.OneToOneField(
        WalletGrant,
        on_delete=models.PROTECT,
        related_name="discount_redemption",
    )
    idempotency_key = models.CharField(max_length=255, unique=True)
    code = models.CharField(max_length=64)
    amount = models.PositiveIntegerField()
    offering_scope = models.JSONField(default=list)
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(amount__gt=0),
                name="wallet_discount_code_redemption_amount_positive",
            ),
        ]


class WalletRedemptionPrompt(models.Model):
    customer = models.OneToOneField(
        "access.Customer",
        on_delete=models.CASCADE,
        related_name="wallet_redemption_prompt",
    )
    created_at = models.DateTimeField(auto_now_add=True)


class WalletTopUpPrompt(models.Model):
    customer = models.OneToOneField(
        "access.Customer",
        on_delete=models.CASCADE,
        related_name="wallet_top_up_prompt",
    )
    created_at = models.DateTimeField(auto_now_add=True)


class ImmutableLedgerQuerySet(models.QuerySet):
    def update(self, **kwargs):
        raise ValueError("Wallet ledger entries are immutable")

    def delete(self):
        raise ValueError("Wallet ledger entries are immutable")


class WalletLedgerEntry(models.Model):
    objects = ImmutableLedgerQuerySet.as_manager()
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="wallet_ledger_entries",
    )
    grant = models.ForeignKey(
        WalletGrant,
        on_delete=models.PROTECT,
        related_name="ledger_entries",
    )
    allocation = models.ForeignKey(
        "WalletAllocation",
        on_delete=models.PROTECT,
        related_name="ledger_entries",
        null=True,
        blank=True,
    )
    amount = models.IntegerField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=~Q(amount=0),
                name="wallet_ledger_entry_amount_nonzero",
            ),
            models.UniqueConstraint(
                fields=["allocation"],
                condition=Q(amount__lt=0, allocation__isnull=False),
                name="unique_wallet_spend_per_allocation",
            ),
            models.UniqueConstraint(
                fields=["allocation"],
                condition=Q(amount__gt=0, allocation__isnull=False),
                name="unique_wallet_reversal_per_allocation",
            ),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValueError("Wallet ledger entries are immutable")
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValueError("Wallet ledger entries are immutable")


class WalletReservation(models.Model):
    customer = models.ForeignKey(
        "access.Customer",
        on_delete=models.PROTECT,
        related_name="wallet_reservations",
    )
    attempt_reference = models.CharField(max_length=255, unique=True)
    kind = models.CharField(max_length=32)
    offering = models.CharField(max_length=64)
    amount_due = models.PositiveIntegerField()
    stars_due = models.PositiveIntegerField()
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(kind__in=["deposit", "final_payment"]),
                name="wallet_reservation_kind_valid",
            ),
            models.CheckConstraint(
                condition=Q(amount_due__gt=0),
                name="wallet_reservation_amount_due_positive",
            ),
        ]


class WalletAllocation(models.Model):
    grant = models.ForeignKey(
        WalletGrant,
        on_delete=models.PROTECT,
        related_name="allocations",
    )
    attempt_reference = models.CharField(max_length=255)
    amount = models.PositiveIntegerField()
    status = models.CharField(
        max_length=16, default="allocated", db_default="allocated"
    )
    created_at = models.DateTimeField(default=timezone.now, db_default=Now())

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(amount__gt=0),
                name="wallet_allocation_amount_positive",
            ),
            models.CheckConstraint(
                condition=Q(status__in=["allocated", "spent", "released"]),
                name="wallet_allocation_status_valid",
            ),
            models.UniqueConstraint(
                fields=["grant", "attempt_reference"],
                name="unique_wallet_allocation_grant_attempt",
            ),
        ]
