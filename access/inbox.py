import json

from django.db import IntegrityError, connection, transaction
from django.utils import timezone
from rest_framework.exceptions import APIException
from rest_framework.response import Response

from access.chat import require_private_chat
from access.membership import require_channel_membership
from access.models import UpdateInbox
from payments.services import PaymentRecoveryPending, recovery_payment_blocked

COMPLETED_HEADER = {"X-Telegram-Update-Status": "completed"}
PENDING_HEADER = {"X-Telegram-Update-Status": "pending"}
FAILED_HEADER = {"X-Telegram-Update-Status": "failed"}


def _status_headers(status):
    if status >= 500:
        return FAILED_HEADER
    return COMPLETED_HEADER


def _has_earlier_pending(row):
    return (
        UpdateInbox.objects.filter(
            customer_id=row.customer_id,
            update_id__lt=row.update_id,
            completed_at__isnull=True,
        )
        .exclude(pk=row.pk)
        .exists()
    )


def _pending_response(row):
    return Response(
        {"status": "pending", "update_id": row.update_id},
        status=202,
        headers=PENDING_HEADER,
    )


def _response_data(value):
    return json.loads(json.dumps(value))


def _api_exception_result(exc):
    if isinstance(exc, APIException) and isinstance(exc.detail, dict):
        if "reason" in exc.detail and "action" in exc.detail:
            return exc.status_code, _response_data(exc.detail)
    return 503, {
        "reason": "temporary_failure",
        "action": "retry_with_same_request",
    }


def _stored_response(row):
    return Response(
        row.result,
        status=row.result_status,
        headers=_status_headers(row.result_status),
    )


def _recheck_replay_access(row):
    require_private_chat(row.payload.get("chat_type"))
    if row.payload.get("kind") in {
        "successful_payment",
        "refund_request",
        "pre_checkout_query",
    }:
        return
    require_channel_membership(row.sender_id)


def _completed_response(row):
    try:
        _recheck_replay_access(row)
        if isinstance(row.result, dict) and (
            "invoice" in row.result
            or (row.payload.get("kind") == "pre_checkout_query" and row.result.get("ok") is True)
        ) and recovery_payment_blocked(row.customer):
            if row.payload.get("kind") == "pre_checkout_query":
                return Response(
                    {"ok": False, "reason": "payment_recovery_pending"},
                    headers=COMPLETED_HEADER,
                )
            raise PaymentRecoveryPending()
    except APIException as exc:
        result_status, result = _api_exception_result(exc)
        return Response(
            result,
            status=result_status,
            headers=_status_headers(result_status),
        )
    return _stored_response(row)


class UpdateConflict(APIException):
    status_code = 409

    def __init__(self):
        super().__init__(
            {
                "reason": "update_id_conflict",
                "action": "use_new_update_id",
            }
        )


def _canonical_payload(payload):
    return json.dumps(payload, sort_keys=True, separators=(",", ":"))


def _receipt_matches(row, sender_id, customer, payload):
    return (
        row.sender_id == sender_id
        and row.customer_id == customer.pk
        and _canonical_payload(row.payload) == _canonical_payload(payload)
    )


def _receive(update_id, sender_id, customer, payload):
    try:
        with transaction.atomic():
            return UpdateInbox.objects.create(
                update_id=update_id,
                sender_id=sender_id,
                customer=customer,
                payload=_response_data(payload),
            )
    except IntegrityError:
        row = UpdateInbox.objects.get(update_id=update_id)
        if not _receipt_matches(row, sender_id, customer, payload):
            raise UpdateConflict() from None
        return row


def receive_and_process(update_id, sender_id, customer, payload, process):
    inbox_row = _receive(update_id, sender_id, customer, payload)
    if inbox_row.completed_at is not None:
        return _completed_response(inbox_row)

    with transaction.atomic():
        row = UpdateInbox.objects.select_for_update().get(pk=inbox_row.pk)
        if row.completed_at is not None:
            return _completed_response(row)
        if row.payload.get("kind") != "pre_checkout_query":
            if _has_earlier_pending(row):
                return _pending_response(row)
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT pg_advisory_xact_lock(%s)", [row.customer_id]
                )
            if _has_earlier_pending(row):
                return _pending_response(row)

        try:
            with transaction.atomic():
                response = process(row.payload, row.sender_id, row.customer)
                result_status = response.status_code
                result = _response_data(response.data)
        except APIException as exc:
            result_status, result = _api_exception_result(exc)

        if result_status >= 500:
            return Response(result, status=result_status, headers=FAILED_HEADER)

        row.result = result
        row.result_status = result_status
        row.completed_at = timezone.now()
        row.save(update_fields=["result", "result_status", "completed_at"])
        return _stored_response(row)
