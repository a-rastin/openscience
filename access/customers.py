import hashlib
import uuid

from django.db import transaction
from rest_framework.exceptions import APIException

from access.models import Customer
from audit.models import ManagerAction
from audit.redaction import normalize_reason

MAX_TELEGRAM_ID = 2**63 - 1


class InvalidCustomerProfile(ValueError):
    pass


class CustomerProfileConflict(Exception):
    def __init__(self, customer):
        self.customer = customer
        super().__init__(f"customer version conflict: latest is {customer.version}")


class CustomerProfileRetryConflict(Exception):
    pass


def _display_name_digest(display_name):
    return hashlib.sha256(display_name.encode("utf-8")).hexdigest()


def _profile_retry_matches(
    existing, customer, actor, expected_version, digest, reason
):
    return (
        existing.manager_id == getattr(actor, "pk", None)
        and existing.target_type == "customer"
        and existing.target_id == str(customer.pk)
        and existing.operation == "update_customer_profile"
        and existing.reason == reason
        and existing.before.get("version") == expected_version
        and existing.after.get("version") == expected_version + 1
        and existing.after.get("display_name_digest") == digest
    )


def update_customer_profile(
    customer_id,
    *,
    expected_version,
    display_name,
    actor,
    correlation_key=None,
    reason="",
):
    if not isinstance(display_name, str) or not display_name.strip():
        raise InvalidCustomerProfile("display_name must be non-empty text")
    display_name = display_name.strip()
    if len(display_name) > 255:
        raise InvalidCustomerProfile(
            "display_name must be at most 255 characters"
        )
    if (
        isinstance(expected_version, bool)
        or not isinstance(expected_version, int)
        or expected_version < 1
    ):
        raise InvalidCustomerProfile(
            "expected_version must be a positive whole number"
        )
    if correlation_key is None:
        correlation_key = uuid.uuid4().hex
    elif (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise InvalidCustomerProfile(
            "correlation_key must be a non-empty string up to 64 characters"
        )
    try:
        reason = normalize_reason(reason)
    except ValueError as exc:
        raise InvalidCustomerProfile(str(exc)) from exc
    digest = _display_name_digest(display_name)
    with transaction.atomic():
        customer = Customer.objects.select_for_update().get(pk=customer_id)
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is not None:
            if not _profile_retry_matches(
                existing,
                customer,
                actor,
                expected_version,
                digest,
                reason,
            ):
                raise CustomerProfileRetryConflict()
            return customer
        if customer.version != expected_version:
            raise CustomerProfileConflict(customer)
        before = {
            "display_name": customer.display_name,
            "version": customer.version,
        }
        customer.display_name = display_name
        customer.version += 1
        customer.save(update_fields=["display_name", "version"])
        ManagerAction.objects.create(
            manager=actor,
            target_type="customer",
            target_id=str(customer.pk),
            operation="update_customer_profile",
            correlation_key=correlation_key,
            reason=reason,
            before=before,
            after={
                "display_name": customer.display_name,
                "version": customer.version,
                "display_name_digest": digest,
            },
        )
        return customer


class SenderIdentityRejected(APIException):
    status_code = 400

    def __init__(self, reason, action):
        super().__init__({"reason": reason, "action": action})


def parse_telegram_sender_id(raw: str | None) -> int:
    if raw is None:
        raise SenderIdentityRejected(
            "missing_sender_identity", "provide_telegram_sender_id"
        )
    if not raw.isascii() or not raw.isdigit() or raw.startswith("0"):
        raise SenderIdentityRejected(
            "invalid_sender_identity", "provide_numeric_telegram_sender_id"
        )
    telegram_id = int(raw)
    if telegram_id > MAX_TELEGRAM_ID:
        raise SenderIdentityRejected(
            "invalid_sender_identity", "provide_numeric_telegram_sender_id"
        )
    return telegram_id


def resolve_customer(telegram_id: int, display_name: str) -> Customer:
    customer, _ = Customer.objects.get_or_create(
        telegram_id=telegram_id,
        defaults={"display_name": display_name},
    )
    return customer
