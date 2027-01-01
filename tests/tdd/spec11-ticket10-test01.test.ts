import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import {
  externalStarsRange,
  reportCustomer,
  reportReceipt,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Adjacent Tehran dates count each external Stars receipt once across midnight", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111001");
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await reportCustomer(client, 111001);
    await reportReceipt(client, customer, "report-before", 13, "2025-03-21T20:29:59.999999Z");
    await reportReceipt(client, customer, "report-at", 17, "2025-03-21T20:30:00Z");
    await reportReceipt(client, customer, "report-after", 19, "2025-03-21T20:30:00.000001Z");

    for (const [start, end, expected] of [
      ["۱۴۰۴/۰۱/۰۱", "۱۴۰۴/۰۱/۰۱", 13],
      ["1404/01/02", "1404/01/02", 36],
      ["1404/01/01", "1404/01/02", 49],
    ] as const) {
      const page = await fetchAdminPage(state, externalStarsRange(start, end), session);
      expect(page.status, page.html.slice(0, 500)).toBe(200);
      expect(page.html).toContain(`<dd id="net-stars">${expected}</dd>`);
    }
  } finally {
    await client.end();
  }
}, 30_000);
