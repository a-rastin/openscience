import json

from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework.exceptions import APIException
from rest_framework.response import Response

from access.models import UpdateInbox

COMPLETED_HEADER = {"X-Telegram-Update-Status": "completed"}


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
        headers=COMPLETED_HEADER,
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
        return UpdateInbox.objects.get(update_id=update_id)


def receive_and_process(update_id, sender_id, customer, payload, process):
    inbox_row = _receive(update_id, sender_id, customer, payload)
    if inbox_row.completed_at is not None:
        return _stored_response(inbox_row)

    with transaction.atomic():
        row = UpdateInbox.objects.select_for_update().get(pk=inbox_row.pk)
        if row.completed_at is not None:
            return _stored_response(row)

        try:
            with transaction.atomic():
                response = process(row.payload, row.sender_id, row.customer)
                result_status = response.status_code
                result = _response_data(response.data)
        except APIException as exc:
            result_status, result = _api_exception_result(exc)

        row.result = result
        row.result_status = result_status
        row.completed_at = timezone.now()
        row.save(update_fields=["result", "result_status", "completed_at"])
        return _stored_response(row)
