import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { succeeded } from "../harness/backup";
import { restoreFixture } from "../harness/restore";

test("Recovery evidence identifies the Manager and outstanding exceptions without disclosing private details", () => {
  const fixture = restoreFixture();
  try {
    fixture.seed(`
import hashlib
from access.models import Customer
from django.contrib.auth import get_user_model
from orders.models import FileReference, Order

get_user_model().objects.create_superuser("${fixture.manager}", password="fixture")
customer = Customer.objects.create(telegram_id=920120706, display_name="Private Customer")
order = Order.objects.create(customer=customer, reference="private-order-name")
for name, content in [("private-deleted.pdf", b"private deleted contents"), ("private-gap.pdf", b"missing bytes")]:
    FileReference.objects.create(order=order, reference=name, storage_path="${fixture.root}/" + name,
        checksum=hashlib.sha256(content).hexdigest(), size=len(content))
`);
    fixture.capture({ "private-deleted.pdf": "private deleted contents" });
    fixture.journal({ order_reference: "private-order-name", file_reference: "private-deleted.pdf", version: 1,
      deleted_at: "2027-01-01T01:00:00+00:00", reason: "sensitive deletion rationale",
      channel_copies: [{ channel_id: "-99012345", message_id: 17 }] });

    const output = String(succeeded(fixture.restore()));
    const evidencePath = join(fixture.workspace, "recovery-evidence.json");
    const raw = readFileSync(evidencePath, "utf8");
    expect(statSync(evidencePath).mode & 0o777).toBe(0o600);
    const evidence = JSON.parse(raw);
    expect(evidence).toEqual(JSON.parse(output));
    const managerID = Number(fixture.query("SELECT id FROM auth_user WHERE username = 'restore-drill-manager'"));
    expect(evidence).toMatchObject({
      state: "manager_review_required",
      recovery_point: { cutoff: "2027-01-01T00:00:00+00:00", release: "test-release" },
      actor: { manager_id: managerID },
      isolation: { application_writes: false, polling: false, dispatch: false, outbound_sends: false },
      deletions: { reapplied: 1, exceptions: [{ issue: "channel_removal_unverified", status: "pending" }] },
      documents: { checked: 1, verified: 0, repairs: [], exceptions: [{ issue: "document_missing" }] },
      quotes: { checked: 0, exceptions: [] },
      wallet: { checked_customers: 0, exceptions: [] },
    });
    expect(evidence.elapsed_seconds).toBeGreaterThan(0);
    expect(fixture.query("SELECT operation FROM audit_manageraction WHERE id = " + evidence.actor.audit_action_id))
      .toBe("validate_recovery");
    expect(fixture.query("SHOW transaction_read_only")).toBe("on");
    for (const privateValue of [
      "fixture-live-secret", "live-db.invalid", "Private Customer", "920120706", fixture.manager, fixture.root,
      "private-order-name", "private-deleted.pdf", "private-gap.pdf", "private deleted contents",
      "-99012345", "sensitive deletion rationale",
    ]) expect(raw).not.toContain(privateValue);
  } finally {
    fixture.cleanup();
  }
}, 120_000);
