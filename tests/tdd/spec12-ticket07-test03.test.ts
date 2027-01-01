import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { succeeded } from "../harness/backup";
import { restoreFixture } from "../harness/restore";

test("Only File References with matching private bytes survive document recovery", () => {
  const fixture = restoreFixture();
  try {
    fixture.seed(`
import hashlib
from access.models import Customer
from django.contrib.auth import get_user_model
from orders.models import FileReference, Order

get_user_model().objects.create_superuser("${fixture.manager}", password="fixture")
customer = Customer.objects.create(telegram_id=920120703, display_name="File fixture")
order = Order.objects.create(customer=customer, reference="restore-repair-order")
for name, content in {
    "intact.pdf": b"intact file",
    "recover.pdf": b"recover this file",
    "wrong.pdf": b"matching bytes",
    "altered.pdf": b"matching copy",
    "deleted.pdf": b"deleted private bytes",
}.items():
    FileReference.objects.create(order=order, reference=name, storage_path="${fixture.root}/" + name,
        checksum=hashlib.sha256(content).hexdigest(), size=len(content))
`);
    fixture.capture({ "intact.pdf": "intact file", "altered.pdf": "altered bytes", "deleted.pdf": "deleted private bytes" });
    fixture.journal({ order_reference: "restore-repair-order", file_reference: "deleted.pdf", version: 1,
      deleted_at: "2027-01-01T01:00:00+00:00", channel_copies: [] });
    const copies = join(fixture.workspace, "..", "copies");
    mkdirSync(copies);
    writeFileSync(join(copies, "recover.pdf"), "recover this file");
    writeFileSync(join(copies, "wrong.pdf"), "incorrect copy");
    writeFileSync(join(copies, "deleted.pdf"), "deleted private bytes");

    const result = JSON.parse(String(succeeded(fixture.restore(["--copies", copies]))));
    expect(readFileSync(join(fixture.workspace, "documents", "recover.pdf"), "utf8")).toBe("recover this file");
    expect(existsSync(join(fixture.workspace, "documents", "wrong.pdf"))).toBe(false);
    expect(existsSync(join(fixture.workspace, "documents", "deleted.pdf"))).toBe(false);
    expect(fixture.query("SELECT reference FROM orders_filereference WHERE available ORDER BY reference"))
      .toBe("intact.pdf\nrecover.pdf");
    const id = (name: string) => Number(fixture.query(`SELECT id FROM orders_filereference WHERE reference = '${name}'`));
    expect(result.documents).toEqual({
      checked: 4,
      verified: 2,
      repairs: [{ file_reference_id: id("recover.pdf"), action: "recovered_from_verified_copy" }],
      exceptions: expect.arrayContaining([
        { file_reference_id: id("altered.pdf"), issue: "document_checksum_mismatch" },
        { file_reference_id: id("wrong.pdf"), issue: "recovery_copy_mismatch" },
      ]),
    });
  } finally {
    fixture.cleanup();
  }
}, 120_000);
