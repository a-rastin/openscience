import json
import logging
from uuid import uuid4

from django.core.management.base import BaseCommand, CommandError
from rest_framework.response import Response

from access.inbox import receive_and_process
from access.models import UpdateInbox
from access.views import _dispatch_update
from audit.models import ManagerAction
from openscience.monitoring import record_heartbeat
from openscience.recovery_context import latest_reconciliation, validated_recovery
from outbox.adapters import CeleryQueue
from outbox.dispatch import dispatch_due
from payments.models import PaymentReceipt
from payments.services import recovery_payment_blocked


logger = logging.getLogger(__name__)


def _replay_update(payload, sender_id, customer):
    if sender_id != customer.telegram_id:
        return Response({"reason": "update_owner_mismatch", "action": "contact_support"}, status=403)
    kind = payload.get("kind")
    if kind == "pre_checkout_query":
        return Response({"ok": False, "reason": "pre_checkout_expired"})
    if kind == "successful_payment":
        charge = payload.get("telegram_payment_charge_id")
        if (
            not recovery_payment_blocked(customer)
            and not PaymentReceipt.objects.filter(customer=customer, telegram_payment_charge_id=charge).exists()
        ):
            return Response({"reason": "payment_recovery_pending", "action": "paysupport"}, status=503)
    return _dispatch_update(payload, sender_id, customer)


class Command(BaseCommand):
    help = "Rebuild pending Telegram updates and Outbox work after a verified restore."

    def add_arguments(self, parser):
        parser.add_argument("--actor", required=True)
        parser.add_argument("--cutoff", required=True)
        parser.add_argument("--limit", type=int, default=100)

    def handle(self, *args, actor, cutoff, limit, **options):
        if limit < 1:
            raise CommandError("Replay limit must be positive")
        manager, _point, validation = validated_recovery(actor, cutoff)
        reconciliation = latest_reconciliation(validation)
        if reconciliation is None or reconciliation.after.get("history_complete") is not True:
            raise CommandError("Complete Stars reconciliation required")

        completed, retry = [], []
        rows = UpdateInbox.objects.filter(
            completed_at__isnull=True, created_at__lte=reconciliation.created_at
        ).select_related("customer").order_by("update_id")[:limit]
        for row in rows:
            try:
                response = receive_and_process(
                    row.update_id, row.sender_id, row.customer, row.payload, _replay_update
                )
            except Exception as exc:
                logger.warning("recovery_inbox_retry inbox_id=%s error_type=%s", row.pk, type(exc).__name__)
                retry.append(row.pk)
            else:
                (retry if response.status_code >= 500 or response.status_code == 202 else completed).append(row.pk)

        dispatched = dispatch_due(CeleryQueue(), limit=limit)
        record_heartbeat("dispatcher", detail={"dispatched": len(dispatched)})
        report = {
            "reconciliation_id": reconciliation.pk,
            "inbox_completed": completed,
            "inbox_retry": retry,
            "outbox_dispatched": dispatched,
            "inbox_remaining": UpdateInbox.objects.filter(
                completed_at__isnull=True, created_at__lte=reconciliation.created_at
            ).count(),
        }
        audit = ManagerAction.objects.create(
            manager=manager,
            target_type="recovery_point",
            target_id=validation.target_id,
            operation="replay_recovery",
            correlation_key=uuid4().hex,
            reason="Rebuilt durable inbox and outbox work",
            after=report,
        )
        return json.dumps({**report, "audit_action_id": audit.pk})
