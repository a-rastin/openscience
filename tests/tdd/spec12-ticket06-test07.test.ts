import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command, succeeded } from "../harness/backup";

test("A private document is archived at the path retained in its database reference", () => {
  const root = mkdtempSync(join(tmpdir(), "openscience-document-backup-"));
  try {
    writeFileSync(join(root, "stored-file"), "synthetic document");
    symlinkSync("stored-file", join(root, "referenced-file"));
    const capture = succeeded(command(".venv/bin/python", ["-c", `
import django
import hashlib
from pathlib import Path
from django.conf import settings
from django.core.management import call_command

django.setup()
from access.models import Customer
from orders.models import FileReference, Order
call_command("migrate", verbosity=0)
customer = Customer.objects.create(telegram_id=120607)
order = Order.objects.create(customer=customer, reference="backup-path-order", title="Backup path")
content = b"synthetic document"
FileReference.objects.create(order=order, reference="backup-path-file",
    storage_path=str(Path(settings.PRIVATE_DOCUMENT_ROOT) / "referenced-file"),
    size=len(content), checksum=hashlib.sha256(content).hexdigest())
call_command("backup_documents")
`], { env: { ...process.env, DJANGO_SETTINGS_MODULE: "openscience.test_settings", PRIVATE_DOCUMENT_ROOT: root } }));
    const names = succeeded(command(".venv/bin/python", ["-c", `
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    print(*archive.namelist(), sep="\\n")
`], { input: capture }));
    expect(String(names).trim()).toBe("documents/referenced-file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
