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
        root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
        documents = FileReference.objects.filter(available=True).exclude(storage_path="")
        with zipfile.ZipFile(sys.stdout.buffer, "w") as archive:
            for document in documents.iterator():
                try:
                    path = Path(document.storage_path).resolve(strict=True)
                    name = f"documents/{path.relative_to(root).as_posix()}"
                    if not path.is_file() or name in archive.NameToInfo:
                        raise ValueError("invalid private file")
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
