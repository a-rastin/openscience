import json
from datetime import timezone
from uuid import uuid4

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction
from django.utils.dateparse import parse_datetime

from audit.models import ManagerAction
from orders.retention import _manager_can_manage
from outbox.telegram import TelegramAdapter, TelegramError
from payments.recovery import IncompleteStarHistory, reconcile_charges, reconcile_refunds, recovery_history


class Command(BaseCommand):
    help = "Reconcile Telegram Stars against an isolated, validated recovery point."

    def add_arguments(self, parser):
        parser.add_argument("--actor", required=True)
        parser.add_argument("--cutoff", required=True)

    def handle(self, *args, actor, cutoff, **options):
        if settings.OPENSCIENCE_ENV != "restore":
            raise CommandError("Isolated restore environment required")
        try:
            point = parse_datetime(cutoff)
        except ValueError:
            point = None
        if point is None or point.tzinfo is None:
            raise CommandError("An explicit recovery cutoff with timezone is required")
        point = point.astimezone(timezone.utc)
        manager = get_user_model().objects.filter(username=actor).first()
        if not _manager_can_manage(manager):
            raise CommandError("Authorized Manager required")
        if not ManagerAction.objects.filter(
            target_type="recovery_point", target_id=point.isoformat(), operation="validate_recovery"
        ).exists():
            raise CommandError("Validated recovery point required")

        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ WRITE")
                cursor.execute("SELECT pg_advisory_xact_lock(%s, %s)", [812, 8])
            try:
                with transaction.atomic():
                    transactions = recovery_history(TelegramAdapter())
                    decisions = reconcile_charges(transactions, point)
                    decisions.extend(reconcile_refunds(transactions))
            except (IncompleteStarHistory, TelegramError):
                result = {"history_complete": False, "decisions": []}
            else:
                result = {"history_complete": True, "decisions": decisions}
            action = ManagerAction.objects.create(
                manager=manager,
                target_type="recovery_point",
                target_id=point.isoformat(),
                operation="reconcile_recovery",
                correlation_key=uuid4().hex,
                reason="Isolated Telegram Stars reconciliation",
                after=result,
            )
        if not result["history_complete"]:
            raise CommandError(f"Telegram Stars history unresolved. Audit action {action.pk}.")
        return json.dumps({**result, "audit_action_id": action.pk})
