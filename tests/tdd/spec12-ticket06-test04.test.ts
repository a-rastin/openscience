import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command, deploymentEnvironment, encryptedSet, offHostClient, recoveryFixture, succeeded } from "../harness/backup";

test("A deletion after capture is recoverable off-host without the original database", () => {
  const fixture = recoveryFixture();
  try {
    const { client, env: remote } = offHostClient(fixture);
    const docs = join(fixture.directory, "documents");
    mkdirSync(docs);
    const document = join(docs, "post-cutoff-document");
    writeFileSync(document, "private data");
    const env = { ...deploymentEnvironment(docs), ...remote, BACKUP_CLIENT_DIRECTORY: client, TEST_DOCUMENT: document };
    const django = (source: string, overrides = {}) =>
      command(".venv/bin/python", ["manage.py", "shell", "-c", source], { env: { ...env, ...overrides } });
    succeeded(django(`
import os
from access.models import Customer
from django.contrib.auth import get_user_model
from orders.models import FileReference, Order
customer = Customer.objects.create(telegram_id=920120604, display_name="Backup fixture")
order = Order.objects.create(customer=customer, reference="deletion-fixture", title="Deletion fixture")
FileReference.objects.create(order=order, reference="post-cutoff-document", purpose="research",
    storage_path=os.environ["TEST_DOCUMENT"], version=2)
get_user_model().objects.create_superuser("backup-deletion-manager", password="synthetic")
`));
    succeeded(fixture.receiver(["receive"], encryptedSet(fixture, "2027-01-01T00:00:00Z")));
    const deleteDocument = `
from datetime import datetime
from django.contrib.auth import get_user_model
from orders.models import FileReference
from orders.retention import delete_retained_document
manager = get_user_model().objects.get(username="backup-deletion-manager")
document = FileReference.objects.get(reference="post-cutoff-document")
delete_retained_document(document.pk, actor=manager, correlation_key="backup-deletion-test",
    reason="retention request", now=datetime.fromisoformat("2027-01-01T01:00:00+00:00"))
`;
    const failed = django(deleteDocument, { TEST_RECOVERY_STORE: "/proc/unavailable-recovery-store" });
    expect(failed.status, String(failed.stderr)).toBe(1);
    expect(String(failed.stderr)).toContain("deletion_evidence_unavailable");
    expect(readFileSync(document, "utf8")).toBe("private data");
    succeeded(django(`
from orders.models import DocumentDeletion, FileReference
assert FileReference.objects.get(reference="post-cutoff-document").available
assert not DocumentDeletion.objects.filter(file_reference__reference="post-cutoff-document").exists()
`));
    succeeded(django(deleteDocument));
    expect(readFileSync(remote.TEST_RECOVERY_WIRE).includes(Buffer.from("post-cutoff-document"))).toBe(false);
    const retrieved = succeeded(command(".venv/bin/python", ["deploy/backup.py", "--store", fixture.store,
      "--keyring", fixture.home, "deletions"], { env: { PATH: process.env.PATH, DB_HOST: "database-unavailable.invalid" } }));
    expect(JSON.parse(String(retrieved))).toEqual([expect.objectContaining({
      file_reference: "post-cutoff-document", order_reference: "deletion-fixture", version: 2,
      deleted_at: "2027-01-01T01:00:00+00:00", reason: "retention request", channel_copies: [],
    })]);
  } finally {
    fixture.cleanup();
  }
}, 40_000);
