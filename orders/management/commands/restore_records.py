import json
from pathlib import Path
import sys
from uuid import uuid4

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction

from audit.models import ManagerAction
from openscience.recovery_checks import check_quotes, check_wallet
from orders.models import FileReference
from orders.recovery import recover_documents, restored_deletion_evidence
from orders.retention import _manager_can_manage


class Command(BaseCommand):
    help = "Validate a restored database and private documents inside an isolated recovery deployment."

    def add_arguments(self, parser):
        parser.add_argument("--actor", required=True)
        parser.add_argument("--source-root", type=Path, required=True)
        parser.add_argument("--cutoff", required=True)
        parser.add_argument("--copies", type=Path)

    def handle(self, *args, actor, source_root, cutoff, copies, **options):
        database = connection.settings_dict
        if (
            settings.OPENSCIENCE_ENV != "restore"
            or database["HOST"] != "/var/run/postgresql"
            or database["NAME"] != "restore"
            or database["USER"] != "restore"
        ):
            raise CommandError("Isolated restore environment required")
        with connection.cursor() as cursor:
            cursor.execute("SHOW listen_addresses")
            if cursor.fetchone()[0]:
                raise CommandError("Recovery PostgreSQL must use a local socket only")

        manager = get_user_model().objects.filter(username=actor).first()
        if not _manager_can_manage(manager):
            raise CommandError("Authorized Manager required")

        records = json.load(sys.stdin)
        with transaction.atomic():
            self._relocate_documents(source_root)
            checks = {
                "deletions": restored_deletion_evidence(records),
                "documents": recover_documents(copies=copies),
                "quotes": check_quotes(),
                "wallet": check_wallet(),
            }
            action = ManagerAction.objects.create(
                manager=manager,
                target_type="recovery_point",
                target_id=cutoff,
                operation="validate_recovery",
                correlation_key=uuid4().hex,
                reason="Isolated recovery validation",
                after={
                    "deletions_reapplied": checks["deletions"]["reapplied"],
                    "documents_verified": checks["documents"]["verified"],
                    "documents_recovered": len(checks["documents"]["repairs"]),
                    "exceptions": {key: len(check["exceptions"]) for key, check in checks.items()},
                },
            )
        return json.dumps({"actor": {"manager_id": manager.pk, "audit_action_id": action.pk}, **checks})

    def _relocate_documents(self, source_root):
        for document in FileReference.objects.exclude(storage_path="").iterator():
            path = Path(document.storage_path)
            if path.is_relative_to(source_root) and ".." not in path.parts:
                relocated = Path(settings.PRIVATE_DOCUMENT_ROOT) / path.relative_to(source_root)
                if path != relocated:
                    document.storage_path = str(relocated)
                    document.save(update_fields=["storage_path"])
