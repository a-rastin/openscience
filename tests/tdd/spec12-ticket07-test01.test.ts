import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { succeeded } from "../harness/backup";
import { restoreFixture } from "../harness/restore";

test("A File Reference deleted after the recovery point stays inaccessible after restore", () => {
  const fixture = restoreFixture();
  try {
    fixture.seed(`
import hashlib
from access.models import Customer
from django.contrib.auth import get_user_model
from orders.models import FileReference, Order
from outbox.models import OutboxWork

get_user_model().objects.create_superuser("${fixture.manager}", password="fixture")
customer = Customer.objects.create(telegram_id=920120701, display_name="Restore fixture")
order = Order.objects.create(customer=customer, reference="restore-deleted-order")
content = b"bytes from before the deletion"
FileReference.objects.create(order=order, reference="restore-deleted-file", version=2,
    storage_path="${fixture.root}/removed.pdf", checksum=hashlib.sha256(content).hexdigest(), size=len(content))
OutboxWork.objects.create(work_type="document_mirror", effect_key="restore-deleted-mirror", target_version=2,
    payload={"document_reference": "restore-deleted-file"})
`);
    fixture.capture({ "removed.pdf": "bytes from before the deletion" });
    fixture.journal({
      order_reference: "restore-deleted-order", file_reference: "restore-deleted-file", version: 2,
      deleted_at: "2027-01-01T01:00:00+00:00", reason: "private deletion request",
      channel_copies: [{ channel_id: "-9001", message_id: 17 }],
    });

    succeeded(fixture.restore());

    expect(fixture.query("SELECT available FROM orders_filereference WHERE reference = 'restore-deleted-file'")).toBe("f");
    expect(existsSync(join(fixture.workspace, "documents", "removed.pdf"))).toBe(false);
    expect(fixture.query("SELECT status FROM outbox_outboxwork WHERE effect_key = 'restore-deleted-mirror'")).toBe("skipped");
    expect(fixture.query("SELECT status FROM orders_deletioncleanuptask WHERE target_type = 'channel_copy' AND message_id = 17"))
      .toBe("pending");
  } finally {
    fixture.cleanup();
  }
}, 120_000);
