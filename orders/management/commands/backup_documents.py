import hashlib
from pathlib import Path
import sys
import zipfile

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from orders.models import FileReference


class Command(BaseCommand):
    help = "Stream verified private documents from the quiesced deployment to a ZIP on stdout."

    def handle(self, *args, **options):
        configured_root = Path(settings.PRIVATE_DOCUMENT_ROOT).absolute()
        root = configured_root.resolve()
        documents = FileReference.objects.filter(available=True).exclude(storage_path="")
        members = set()
        with zipfile.ZipFile(sys.stdout.buffer, "w") as archive:
            for document in documents.iterator():
                try:
                    reference_path = Path(document.storage_path).absolute()
                    relative = reference_path.relative_to(configured_root)
                    path = reference_path.resolve(strict=True)
                    name = f"documents/{relative.as_posix()}"
                    if (
                        ".." in relative.parts or not path.is_relative_to(root)
                        or not path.is_file() or name in members
                    ):
                        raise ValueError("invalid private file")
                    members.add(name)
                    digest = hashlib.sha256()
                    with path.open("rb") as source, archive.open(name, "w", force_zip64=True) as target:
                        for chunk in iter(lambda: source.read(1024 * 1024), b""):
                            target.write(chunk)
                            digest.update(chunk)
                    if (
                        digest.hexdigest() != document.checksum
                        or archive.getinfo(name).file_size != document.size
                    ):
                        raise ValueError("private file does not match its database reference")
                except (OSError, ValueError) as exc:
                    raise CommandError("Private document verification failed") from exc
