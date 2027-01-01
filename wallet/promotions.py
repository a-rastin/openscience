import uuid
from datetime import datetime, timezone as datetime_timezone

from django.db import IntegrityError, transaction
from django.utils import timezone

from audit.models import ManagerAction
from audit.redaction import normalize_reason
from catalog.models import Offering
from wallet.models import DISCOUNT_CODE_UNIQUE_CONSTRAINT, DiscountCode


class InvalidDiscountCode(ValueError):
    pass


class DiscountCodeConflict(ValueError):
    pass


class DiscountCodeStale(Exception):
    def __init__(self, latest):
        self.latest = latest
        super().__init__(
            f"discount code changed: latest version is {latest.version}"
        )


def _is_duplicate_code(error):
    diagnostic = getattr(error.__cause__, "diag", None)
    return (
        getattr(diagnostic, "constraint_name", None) == DISCOUNT_CODE_UNIQUE_CONSTRAINT
    )


def _validate_code(code):
    if not isinstance(code, str) or not code.strip() or len(code.strip()) > 64:
        raise InvalidDiscountCode("code must be a non-empty string up to 64 characters")
    return code.strip()


def _validate_amount(amount):
    if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
        raise InvalidDiscountCode("amount must be a positive whole number of Stars")
    return amount


def _validate_deadline(deadline):
    if deadline is None:
        return None
    if not isinstance(deadline, datetime) or timezone.is_naive(deadline):
        raise InvalidDiscountCode("deadline must be a timezone-aware instant")
    return deadline.astimezone(datetime_timezone.utc)


def _normalize_offering_scope(offering_scope):
    if offering_scope is None:
        return []
    if isinstance(offering_scope, str) or not isinstance(
        offering_scope, (list, tuple, set)
    ):
        raise InvalidDiscountCode("offering_scope must be a collection of offerings")
    if not offering_scope:
        raise InvalidDiscountCode("selected offering scope cannot be empty")
    keys = []
    for item in offering_scope:
        key = item.key if isinstance(item, Offering) else item
        if not isinstance(key, str) or not key.strip():
            raise InvalidDiscountCode("offering_scope must contain offering keys")
        keys.append(key.strip())
    keys = sorted(set(keys))
    known = {
        offering.key: offering
        for offering in Offering.objects.filter(key__in=keys)
    }
    if set(known) != set(keys):
        raise InvalidDiscountCode("offering_scope contains an unknown offering")
    return [known[key] for key in keys]


def _validate_actor(actor):
    if actor is None or not getattr(actor, "pk", None):
        raise InvalidDiscountCode("an acting Manager is required")
    return actor


def _validate_correlation_key(correlation_key):
    if correlation_key is None:
        return uuid.uuid4().hex
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise InvalidDiscountCode("correlation_key must be a non-empty string")
    return correlation_key


def _validate_reason(reason):
    try:
        return normalize_reason(reason)
    except ValueError as exc:
        raise InvalidDiscountCode(str(exc)) from exc


def _deadline_value(deadline):
    if deadline is None:
        return None
    return (
        deadline.astimezone(datetime_timezone.utc)
        .isoformat()
        .replace("+00:00", "Z")
    )


def _terms(discount):
    return {
        "code": discount.code,
        "amount": discount.amount,
        "offering_scope": sorted(
            discount.offering_scope.values_list("key", flat=True)
        ),
        "deadline": _deadline_value(discount.deadline),
        "version": discount.version,
    }


def _terms_values(code, amount, offerings, deadline, version):
    return {
        "code": code,
        "amount": amount,
        "offering_scope": sorted(offering.key for offering in offerings),
        "deadline": _deadline_value(deadline),
        "version": version,
    }


def _issue_retry_matches(existing, discount, actor, terms, reason):
    return (
        existing.manager_id == getattr(actor, "pk", None)
        and existing.target_type == "discount_code"
        and existing.target_id == str(discount.pk)
        and existing.operation == "issue_discount_code"
        and existing.reason == reason
        and existing.before == {}
        and existing.after == terms
    )


def _update_retry_matches(
    existing, discount, actor, expected_version, terms, reason
):
    return (
        existing.manager_id == getattr(actor, "pk", None)
        and existing.target_type == "discount_code"
        and existing.target_id == str(discount.pk)
        and existing.operation == "update_discount_code"
        and existing.reason == reason
        and existing.after == terms
        and discount.version == expected_version + 1
    )


def issue_discount_code(
    *,
    code,
    amount,
    offering_scope=None,
    deadline=None,
    actor,
    correlation_key=None,
    reason="",
):
    code = _validate_code(code)
    amount = _validate_amount(amount)
    offerings = _normalize_offering_scope(offering_scope)
    deadline = _validate_deadline(deadline)
    actor = _validate_actor(actor)
    correlation_key = _validate_correlation_key(correlation_key)
    reason = _validate_reason(reason)
    try:
        with transaction.atomic():
            existing = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            expected_terms = _terms_values(
                code, amount, offerings, deadline, 1
            )
            if existing is not None:
                discount = DiscountCode.objects.filter(
                    pk=existing.target_id
                ).first()
                if (
                    discount is not None
                    and _issue_retry_matches(
                        existing, discount, actor, expected_terms, reason
                    )
                ):
                    return discount
                raise DiscountCodeConflict(
                    "correlation key belongs to a different change"
                )
            if DiscountCode.objects.filter(code__iexact=code).exists():
                raise DiscountCodeConflict("a Discount Code with this code already exists")
            discount = DiscountCode.objects.create(
                code=code, amount=amount, deadline=deadline
            )
            discount.offering_scope.set(offerings)
            ManagerAction.objects.create(
                manager=actor,
                target_type="discount_code",
                target_id=str(discount.pk),
                operation="issue_discount_code",
                correlation_key=correlation_key,
                reason=reason,
                before={},
                after=_terms(discount),
            )
            return discount
    except IntegrityError as exc:
        if not _is_duplicate_code(exc):
            raise
        raise DiscountCodeConflict("a Discount Code with this code already exists") from exc


def update_discount_code(
    discount_code_id,
    *,
    expected_version,
    code,
    amount,
    offering_scope,
    deadline,
    actor,
    correlation_key=None,
    reason="",
):
    code = _validate_code(code)
    amount = _validate_amount(amount)
    offerings = _normalize_offering_scope(offering_scope)
    deadline = _validate_deadline(deadline)
    actor = _validate_actor(actor)
    correlation_key = _validate_correlation_key(correlation_key)
    reason = _validate_reason(reason)
    if isinstance(expected_version, bool) or not isinstance(expected_version, int) or expected_version < 1:
        raise InvalidDiscountCode("expected_version must be a positive whole number")
    with transaction.atomic():
        discount = DiscountCode.objects.select_for_update().get(pk=discount_code_id)
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        expected_terms = _terms_values(
            code,
            amount,
            offerings,
            deadline,
            expected_version + 1,
        )
        if existing is not None:
            if _update_retry_matches(
                existing,
                discount,
                actor,
                expected_version,
                expected_terms,
                reason,
            ):
                return discount
            raise DiscountCodeConflict(
                "correlation key belongs to a different change"
            )
        if discount.version != expected_version:
            raise DiscountCodeStale(discount)
        duplicate = DiscountCode.objects.filter(code__iexact=code).exclude(
            pk=discount.pk
        )
        if duplicate.exists():
            raise DiscountCodeConflict("a Discount Code with this code already exists")
        before = _terms(discount)
        discount.code = code
        discount.amount = amount
        discount.deadline = deadline
        discount.version += 1
        discount.updated_at = timezone.now()
        try:
            discount.save(
                update_fields=["code", "amount", "deadline", "version", "updated_at"]
            )
        except IntegrityError as exc:
            if not _is_duplicate_code(exc):
                existing_retry = ManagerAction.objects.filter(
                    correlation_key=correlation_key
                ).first()
                if existing_retry is not None and _update_retry_matches(
                    existing_retry,
                    discount,
                    actor,
                    expected_version,
                    expected_terms,
                    reason,
                ):
                    return discount
                raise
            raise DiscountCodeConflict(
                "a Discount Code with this code already exists"
            ) from exc
        discount.offering_scope.set(offerings)
        ManagerAction.objects.create(
            manager=actor,
            target_type="discount_code",
            target_id=str(discount.pk),
            operation="update_discount_code",
            correlation_key=correlation_key,
            reason=reason,
            before=before,
            after=_terms(discount),
        )
        return discount
