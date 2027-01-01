import uuid
from datetime import datetime, timezone as datetime_timezone

from django.db import transaction

from access.models import Configuration, Customer
from audit.models import ManagerAction
from audit.redaction import normalize_reason
from outbox.models import NotificationPolicy
from outbox.services import commit_obligation


class InvalidNotificationPolicy(ValueError):
    pass


class NotificationPolicyConflict(Exception):
    def __init__(self, latest):
        self.latest = latest
        super().__init__(
            f"notification policy version conflict: latest is {latest.version}"
        )


class NotificationRetryNotFound(Exception):
    pass


class NotificationRetryConflict(Exception):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(f"notification retry conflict: {reason}")


def notification_retry_conflict_reason(work, *, now=None):
    from outbox import clock

    now = now or clock.now()
    if work.lease_expires_at is not None and work.lease_expires_at > now:
        return "notification_in_progress"
    if work.completed_at is not None or work.status in {
        "completed",
        "skipped",
    }:
        return "notification_completed"
    if (
        isinstance(work.outcome, dict)
        and work.outcome.get("state") == "succeeded"
    ):
        return "notification_completed"
    if not (
        work.status == "exhausted"
        or (
            work.status == "pending"
            and work.attempt_count > 0
            and work.failure_reason
        )
    ):
        return "notification_not_failed"
    return None


def _retry_state(work):
    return {
        "effect_key": work.effect_key,
        "status": work.status,
        "attempt_count": work.attempt_count,
        "failure_reason": work.failure_reason,
        "next_retry_at": (
            work.next_retry_at.astimezone(datetime_timezone.utc).isoformat()
            if work.next_retry_at is not None
            else None
        ),
    }


def retry_notification(work_id, *, actor, correlation_key, reason=""):
    from outbox import clock
    from outbox.models import OutboxWork

    reason = normalize_reason(reason)
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise NotificationRetryConflict("invalid_correlation_key")
    if actor is None or not getattr(actor, "pk", None):
        raise NotificationRetryConflict("unauthorized")
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().filter(pk=work_id).first()
        if work is None:
            raise NotificationRetryNotFound()
        if work.work_type != "notification":
            raise NotificationRetryConflict("not_notification")
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is not None:
            if (
                existing.manager_id == actor.pk
                and existing.target_type == "outbox_work"
                and existing.target_id == str(work.pk)
                and existing.operation == "retry_notification"
                and existing.reason == reason
            ):
                return work
            raise NotificationRetryConflict("retry_key_conflict")
        conflict = notification_retry_conflict_reason(work)
        if conflict is not None:
            raise NotificationRetryConflict(conflict)
        before = _retry_state(work)
        work.status = "pending"
        work.failure_reason = ""
        work.outcome = None
        work.completed_at = None
        work.next_retry_at = clock.now()
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "failure_reason",
                "outcome",
                "completed_at",
                "next_retry_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        ManagerAction.objects.create(
            manager=actor,
            target_type="outbox_work",
            target_id=str(work.pk),
            operation="retry_notification",
            correlation_key=correlation_key,
            reason=reason,
            before=before,
            after=_retry_state(work),
        )
        return work


def optional_notifications_enabled():
    value = (
        Configuration.objects.filter(pk=1)
        .values_list("optional_notifications_enabled", flat=True)
        .first()
    )
    return True if value is None else value


def commit_optional_notification(
    *, effect_key, target_version, payload=None, next_retry_at=None
):
    if not optional_notifications_enabled():
        return None
    payload = dict(payload or {})
    payload["optional"] = True
    return commit_obligation(
        work_type="notification",
        effect_key=effect_key,
        target_version=target_version,
        payload=payload,
        next_retry_at=next_retry_at,
    )


def normalize_message(value):
    if not isinstance(value, str) or not value.strip():
        raise InvalidNotificationPolicy("Notification message cannot be empty.")
    return value.strip()


def normalize_schedule(value):
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            raise InvalidNotificationPolicy(
                "Schedule must include a timezone."
            )
        return value.astimezone(datetime_timezone.utc)
    if isinstance(value, str):
        from orders.services import parse_tehran_datetime

        try:
            return parse_tehran_datetime(value)
        except ValueError as exc:
            raise InvalidNotificationPolicy(
                "Enter a valid Tehran Solar Hijri schedule."
            ) from exc
    raise InvalidNotificationPolicy("Schedule must be a Tehran datetime.")


def normalize_recipients(value):
    if value is None:
        return []
    try:
        items = list(value)
    except TypeError as exc:
        raise InvalidNotificationPolicy("Recipients must be a list.") from exc
    ids = []
    for item in items:
        if isinstance(item, Customer):
            customer_id = item.pk
        elif isinstance(item, int) and not isinstance(item, bool):
            customer_id = item
        else:
            raise InvalidNotificationPolicy("Recipients must be Customers.")
        if customer_id not in ids:
            ids.append(customer_id)
    customers = {
        customer.pk: customer
        for customer in Customer.objects.filter(pk__in=ids)
    }
    if len(customers) != len(ids):
        raise InvalidNotificationPolicy("Recipients must be existing Customers.")
    return [customers[customer_id] for customer_id in ids]


def _normalize_version(expected_version):
    if (
        isinstance(expected_version, bool)
        or not isinstance(expected_version, int)
        or expected_version < 1
    ):
        raise InvalidNotificationPolicy(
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
        raise InvalidNotificationPolicy(
            "correlation_key must be a non-empty string up to 64 characters"
        )
    return correlation_key


def _normalize_reason(reason):
    try:
        return normalize_reason(reason)
    except ValueError as exc:
        raise InvalidNotificationPolicy(str(exc)) from exc


def validate_readiness(readiness_enabled, readiness_recipient):
    if readiness_enabled is not True:
        raise InvalidNotificationPolicy(
            "Readiness notices must remain enabled."
        )
    if (
        not isinstance(readiness_recipient, str)
        or readiness_recipient.strip().lower() != "customer"
    ):
        raise InvalidNotificationPolicy(
            "The required readiness recipient is the Order Customer."
        )
    return "customer"


def _state(policy, configuration, recipient_ids):
    return {
        "message": policy.message,
        "recipient_customer_ids": recipient_ids,
        "scheduled_at": (
            policy.scheduled_at.astimezone(datetime_timezone.utc).isoformat()
            if policy.scheduled_at is not None
            else None
        ),
        "readiness_enabled": policy.readiness_enabled,
        "readiness_recipient": policy.readiness_recipient,
        "optional_notifications_enabled": (
            configuration.optional_notifications_enabled
        ),
        "version": policy.version,
    }


def _retry_matches(
    existing,
    policy,
    configuration,
    actor,
    expected_version,
    reason,
    message,
    recipients,
    scheduled_at,
    optional_enabled,
):
    current_ids = list(
        policy.recipients.order_by("pk").values_list("pk", flat=True)
    )
    redacted_after = _state_for_audit(policy, configuration, current_ids)
    return (
        existing.manager_id == getattr(actor, "pk", None)
        and existing.target_type == "notification_policy"
        and existing.target_id == str(policy.pk)
        and existing.operation == "update_notification_policy"
        and existing.reason == reason
        and policy.version == expected_version + 1
        and existing.after == redacted_after
        and policy.message == message
        and current_ids == [customer.pk for customer in recipients]
        and policy.scheduled_at == scheduled_at
        and configuration.optional_notifications_enabled == optional_enabled
    )


def _supersede_pending_policy_notifications(policy):
    from outbox import clock
    from outbox.models import OutboxWork
    from outbox.worker import _record_notification_attempt

    now = clock.now()
    pending = list(
        OutboxWork.objects.select_for_update()
        .filter(
            work_type="notification",
            status="pending",
            completed_at__isnull=True,
            effect_key__startswith="notification:policy:",
            target_version__lt=policy.version,
        )
        .order_by("id")
    )
    for work in pending:
        if (
            isinstance(work.outcome, dict)
            and work.outcome.get("state") == "succeeded"
        ):
            continue
        reason = "notification_policy_superseded"
        work.status = "skipped"
        work.outcome = {"state": "skipped", "reason": reason}
        work.attempt_count += 1
        work.completed_at = now
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "outcome",
                "attempt_count",
                "completed_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        _record_notification_attempt(
            work,
            outcome="skipped",
            attempted_at=now,
            failure_reason=reason,
        )


def _state_for_audit(policy, configuration, recipient_ids):
    from audit.redaction import redact_audit_details

    state = _state(policy, configuration, recipient_ids)
    return redact_audit_details({}, state)[1]


def update_notification_policy(
    *,
    expected_version,
    message,
    recipients,
    scheduled_at,
    optional_notifications_enabled,
    readiness_enabled,
    readiness_recipient,
    actor,
    correlation_key=None,
    reason="",
):
    message = normalize_message(message)
    recipients = normalize_recipients(recipients)
    scheduled_at = normalize_schedule(scheduled_at)
    expected_version = _normalize_version(expected_version)
    if not isinstance(optional_notifications_enabled, bool):
        raise InvalidNotificationPolicy(
            "optional_notifications_enabled must be true or false"
        )
    readiness_recipient = validate_readiness(
        readiness_enabled, readiness_recipient
    )
    if actor is None or not getattr(actor, "pk", None):
        raise InvalidNotificationPolicy("an acting Manager is required")
    correlation_key = _normalize_correlation_key(correlation_key)
    reason = _normalize_reason(reason)
    with transaction.atomic():
        policy = NotificationPolicy.objects.select_for_update().get(pk=1)
        configuration = Configuration.objects.select_for_update().get(pk=1)
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is not None:
            if _retry_matches(
                existing,
                policy,
                configuration,
                actor,
                expected_version,
                reason,
                message,
                recipients,
                scheduled_at,
                optional_notifications_enabled,
            ):
                return policy
            raise NotificationPolicyConflict(policy)
        if policy.version != expected_version:
            raise NotificationPolicyConflict(policy)
        before = _state_for_audit(
            policy,
            configuration,
            list(
                policy.recipients.order_by("pk").values_list("pk", flat=True)
            ),
        )
        policy.message = message
        policy.scheduled_at = scheduled_at
        policy.readiness_enabled = True
        policy.readiness_recipient = readiness_recipient
        policy.version += 1
        policy.save(
            update_fields=[
                "message",
                "scheduled_at",
                "readiness_enabled",
                "readiness_recipient",
                "version",
            ]
        )
        policy.recipients.set(recipients)
        configuration.optional_notifications_enabled = (
            optional_notifications_enabled
        )
        configuration.save(update_fields=["optional_notifications_enabled"])
        _supersede_pending_policy_notifications(policy)
        recipient_ids = [customer.pk for customer in recipients]
        if optional_notifications_enabled and scheduled_at is not None:
            for customer in recipients:
                commit_obligation(
                    work_type="notification",
                    effect_key=(
                        f"notification:policy:{policy.version}:"
                        f"{customer.pk}"
                    ),
                    target_version=policy.version,
                    payload={
                        "policy_version": policy.version,
                        "customer_id": customer.pk,
                        "telegram_id": customer.telegram_id,
                        "text": message,
                        "scheduled_at": scheduled_at.isoformat(),
                        "optional": True,
                    },
                    next_retry_at=scheduled_at,
                )
        after = _state_for_audit(policy, configuration, recipient_ids)
        ManagerAction.objects.create(
            manager=actor,
            target_type="notification_policy",
            target_id=str(policy.pk),
            operation="update_notification_policy",
            correlation_key=correlation_key,
            reason=reason,
            before=before,
            after=after,
        )
        return policy
