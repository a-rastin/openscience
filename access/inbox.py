from django.db import transaction
from django.utils import timezone
from rest_framework.response import Response

from access.models import UpdateInbox

COMPLETED_HEADER = {"X-Telegram-Update-Status": "completed"}


def receive_and_process(update_id, sender_id, customer, payload, process):
    with transaction.atomic():
        row = (
            UpdateInbox.objects.select_for_update()
            .filter(update_id=update_id)
            .first()
        )
        if row is None:
            row = UpdateInbox.objects.create(
                update_id=update_id,
                sender_id=sender_id,
                customer=customer,
                payload=payload,
            )
        elif row.completed_at is not None:
            return Response(
                row.result,
                status=row.result_status,
                headers=COMPLETED_HEADER,
            )

        response = process(row.payload, row.sender_id, row.customer)
        row.result = response.data
        row.result_status = response.status_code
        row.completed_at = timezone.now()
        row.save(update_fields=["result", "result_status", "completed_at"])
        return Response(
            row.result, status=row.result_status, headers=COMPLETED_HEADER
        )
