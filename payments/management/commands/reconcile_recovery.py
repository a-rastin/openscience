import json
from uuid import uuid4

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction

from audit.models import ManagerAction
from openscience.recovery_context import validated_recovery
from outbox.recovery import reconcile_refunds
from outbox.telegram import TelegramAdapter, TelegramError
from payments.recovery import (
    IncompleteStarHistory,
    quarantine_unverified_updates,
    reconcile_charges,
    recovery_history,
    restored_payment_updates,
)


class Command(BaseCommand):
    help = "Reconcile Telegram Stars against an isolated, validated recovery point."

    def add_arguments(self, parser):
        parser.add_argument("--actor", required=True)
        parser.add_argument("--cutoff", required=True)

    def handle(self, *args, actor, cutoff, **options):
        if settings.OPENSCIENCE_ENV != "restore":
            raise CommandError("Isolated restore environment required")
        manager, point, validation = validated_recovery(actor, cutoff)

        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ WRITE")
                cursor.execute("SELECT pg_advisory_xact_lock(%s, %s)", [812, 8])
            try:
                with transaction.atomic():
                    transactions = recovery_history(
                        TelegramAdapter(), expected_username=settings.TELEGRAM_BOT_USERNAME
                    )
                    updates = restored_payment_updates()
                    pending_charges = {
                        charge for row in updates
                        if isinstance(charge := row.payload.get("telegram_payment_charge_id"), str)
                    }
                    decisions = reconcile_charges(transactions, point, pending_charges=pending_charges)
                    decisions.extend(reconcile_refunds(transactions, point))
                    decisions.extend(quarantine_unverified_updates(updates))
            except (IncompleteStarHistory, TelegramError):
                result = {"history_complete": False, "decisions": []}
            else:
                result = {
                    "history_complete": True,
                    "transactions_examined": len(transactions),
                    "decisions": decisions,
                }
            action = ManagerAction.objects.create(
                manager=manager,
                target_type="recovery_point",
                target_id=validation.target_id,
                operation="reconcile_recovery",
                correlation_key=uuid4().hex,
                reason="Isolated Telegram Stars reconciliation",
                after=result,
            )
        if not result["history_complete"]:
            raise CommandError(f"Telegram Stars history unresolved. Audit action {action.pk}.")
        return json.dumps({**result, "audit_action_id": action.pk})
