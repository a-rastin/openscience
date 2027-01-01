import json
from pathlib import Path
import sys

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import connection

from openscience.recovery_checks import check_quotes, check_wallet
from orders.models import FileReference
from orders.recovery import export_deletion_records, reapply_deletion_records, recover_documents
from orders.retention import _manager_can_manage


class Command(BaseCommand):
    help = "Reapply authorized deletion records inside an isolated recovery deployment."

    def add_arguments(self, parser):
        parser.add_argument("--actor", required=True)
        parser.add_argument("--source-root", type=Path, required=True)

        parser.add_argument("--copies", type=Path)

    def handle(self, *args, actor, source_root, copies, **options):
        if settings.OPENSCIENCE_ENV != "restore" or connection.settings_dict["HOST"] != "/var/run/postgresql":
            raise CommandError("Isolated restore environment required")
        manager = get_user_model().objects.filter(username=actor).first()
        if not _manager_can_manage(manager):
            raise CommandError("Authorized Manager required")

        records = json.load(sys.stdin)
        for document in FileReference.objects.exclude(storage_path="").iterator():
            path = Path(document.storage_path)
            if path.is_relative_to(source_root) and ".." not in path.parts:
                relocated = Path(settings.PRIVATE_DOCUMENT_ROOT) / path.relative_to(source_root)
                if path != relocated:
                    document.storage_path = str(relocated)
                    document.save(update_fields=["storage_path"])
        reapplied = reapply_deletion_records([*export_deletion_records(), *records])
        documents = recover_documents(copies=copies)
        return json.dumps({
            "deletions_reapplied": len(reapplied),
            "documents": documents,
            "quotes": check_quotes(),
            "wallet": check_wallet(),
        })
