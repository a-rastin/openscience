import re
import uuid

from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.validators import validate_email
from django.db import transaction

from access.models import Configuration
from audit.models import ManagerAction
from audit.redaction import normalize_reason, redact_audit_details

_TELEGRAM_HANDLE = re.compile(
    r"^(?:@?[A-Za-z0-9_]{3,64}|https?://t\.me/[A-Za-z0-9_]{3,64})$"
)


class InvalidConfiguration(ValueError):
    pass


class ConfigurationConflict(Exception):
    def __init__(self, latest):
        self.latest = latest
        super().__init__(
            f"configuration version conflict: latest is {latest.version}"
        )


def normalize_terms(value):
    if not isinstance(value, str) or not value.strip():
        raise InvalidConfiguration("Terms cannot be empty.")
    return value.strip()


def normalize_synthetic_data_terms(value):
    if not isinstance(value, str) or not value.strip():
        raise InvalidConfiguration("Synthetic Data terms cannot be empty.")
    return value.strip()


def normalize_support_telegram(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise InvalidConfiguration("support_telegram must be text")
    value = value.strip()
    if not value:
        return ""
    if len(value) > 255:
        raise InvalidConfiguration(
            "support_telegram must be at most 255 characters"
        )
    if not _TELEGRAM_HANDLE.fullmatch(value):
        raise InvalidConfiguration(
            "support_telegram must be a Telegram username or t.me link"
        )
    return value


def normalize_support_email(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise InvalidConfiguration("support_email must be text")
    value = value.strip()
    if not value:
        return ""
    if len(value) > 254:
        raise InvalidConfiguration(
            "support_email must be at most 254 characters"
        )
    try:
        validate_email(value)
    except DjangoValidationError as exc:
        raise InvalidConfiguration(
            "support_email must be a valid email address"
        ) from exc
    return value


def _normalize_version(expected_version):
    if (
        isinstance(expected_version, bool)
        or not isinstance(expected_version, int)
        or expected_version < 1
    ):
        raise InvalidConfiguration(
            "expected_version must be a positive whole number"
        )
    return expected_version


def _normalize_correlation_key(correlation_key):
    if correlation_key is None:
        return uuid.uuid4().hex
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise InvalidConfiguration(
            "correlation_key must be a non-empty string up to 64 characters"
        )
    return correlation_key


def _normalize_reason(reason):
    try:
        return normalize_reason(reason)
    except ValueError as exc:
        raise InvalidConfiguration(str(exc)) from exc


def _state(configuration):
    return {
        "terms": configuration.terms,
        "support_telegram": configuration.support_telegram,
        "support_email": configuration.support_email,
        "synthetic_data_terms": configuration.synthetic_data_terms,
        "synthetic_data_terms_version": (
            configuration.synthetic_data_terms_version
        ),
        "version": configuration.version,
    }


def _retry_matches(
    existing, configuration, actor, expected_version, reason
):
    _, redacted_state = redact_audit_details({}, _state(configuration))
    return (
        existing.manager_id == getattr(actor, "pk", None)
        and existing.target_type == "configuration"
        and existing.target_id == str(configuration.pk)
        and existing.operation == "update_configuration"
        and existing.reason == reason
        and configuration.version == expected_version + 1
        and existing.after == redacted_state
    )


def update_configuration(
    *,
    expected_version,
    terms,
    support_telegram,
    support_email,
    synthetic_data_terms,
    actor,
    correlation_key=None,
    reason="",
):
    terms = normalize_terms(terms)
    support_telegram = normalize_support_telegram(support_telegram)
    support_email = normalize_support_email(support_email)
    synthetic_data_terms = normalize_synthetic_data_terms(
        synthetic_data_terms
    )
    expected_version = _normalize_version(expected_version)
    if actor is None or not getattr(actor, "pk", None):
        raise InvalidConfiguration("an acting Manager is required")
    correlation_key = _normalize_correlation_key(correlation_key)
    reason = _normalize_reason(reason)
    with transaction.atomic():
        configuration = Configuration.objects.select_for_update().get(pk=1)
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is not None:
            if _retry_matches(
                existing, configuration, actor, expected_version, reason
            ):
                return configuration
            raise ConfigurationConflict(configuration)
        if configuration.version != expected_version:
            raise ConfigurationConflict(configuration)
        before = _state(configuration)
        configuration.terms = terms
        configuration.support_telegram = support_telegram
        configuration.support_email = support_email
        if configuration.synthetic_data_terms != synthetic_data_terms:
            configuration.synthetic_data_terms = synthetic_data_terms
            configuration.synthetic_data_terms_version += 1
        configuration.version += 1
        configuration.save(
            update_fields=[
                "terms",
                "support_telegram",
                "support_email",
                "synthetic_data_terms",
                "synthetic_data_terms_version",
                "version",
            ]
        )
        ManagerAction.objects.create(
            manager=actor,
            target_type="configuration",
            target_id=str(configuration.pk),
            operation="update_configuration",
            correlation_key=correlation_key,
            reason=reason,
            before=before,
            after=_state(configuration),
        )
        return configuration
