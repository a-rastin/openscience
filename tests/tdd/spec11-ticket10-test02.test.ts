import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { externalStarsRange } from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("External Stars receipts reject reversed and invalid Solar Hijri ranges", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111002");
  for (const [start, end, message] of [
    ["1404/01/03", "1404/01/02", "End date must be on or after the start date."],
    ["1404/07/31", "1404/08/01", "Enter a valid Solar Hijri date."],
    ["1404/01/01", "", "id=\"id_end_error\""],
    ["9999/01/01", "9999/01/01", "Enter a valid Solar Hijri date."],
  ]) {
    const page = await fetchAdminPage(state, externalStarsRange(start, end), session);
    expect(page.status, page.html.slice(0, 500)).toBe(400);
    expect(page.html).toContain(message);
    expect(page.html).not.toContain('id="net-stars"');
  }
}, 30_000);
