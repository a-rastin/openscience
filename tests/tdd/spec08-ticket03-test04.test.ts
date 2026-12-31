import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("An identical acceptance retry returns the original commitment while a fresh key cannot move the deadline or duplicate audit", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2026-02-01T08:00:00Z")).status).toBe(200);

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const order = await seedReviewOrder(client, state, "980731", "retry", 425);
    await order.checkout();
    expect((await setClock("2026-02-03T08:00:00Z")).status).toBe(200);

    const session = await createManagerSession("accept-retry-manager-980731");
    const acceptPath = `/admin/orders/order/${order.orderId}/accept/`;
    const page = await fetchAdminPage(state, acceptPath, session);
    expect(page.status).toBe(200);
    const fields = {
      expected_version: "1",
      correlation_key: "retry-accept-key-980731",
    };
    const accepted = await postAdminForm(state, acceptPath, session, page, fields);
    expect(accepted.status).toBe(302);

    const commitment = async () => {
      const result = await client.query(
        `SELECT state, version, accepted_at, due_at
         FROM orders_order WHERE id = $1`,
        [order.orderId],
      );
      return {
        state: result.rows[0].state,
        version: result.rows[0].version,
        accepted_at: result.rows[0].accepted_at.toISOString(),
        due_at: result.rows[0].due_at.toISOString(),
      };
    };
    const original = await commitment();
    expect(original).toEqual({
      state: "accepted",
      version: 2,
      accepted_at: "2026-02-03T08:00:00.000Z",
      due_at: "2026-02-06T08:00:00.000Z",
    });

    expect((await setClock("2026-02-10T08:00:00Z")).status).toBe(200);
    const replay = await postAdminForm(state, acceptPath, session, page, fields);
    expect(replay.status).toBe(302);
    expect(await commitment()).toEqual(original);

    const changedInput = await postAdminForm(state, acceptPath, session, page, {
      ...fields,
      expected_version: "2",
    });
    expect(changedInput.status).toBe(409);
    expect(await commitment()).toEqual(original);

    const freshKey = await postAdminForm(state, acceptPath, session, page, {
      expected_version: "2",
      correlation_key: "fresh-accept-key-980731",
    });
    expect(freshKey.status).toBe(409);
    expect(await commitment()).toEqual(original);

    const audits = await client.query(
      `SELECT correlation_key, operation FROM audit_manageraction
       WHERE target_type = 'order' AND target_id = $1`,
      [String(order.orderId)],
    );
    expect(audits.rows).toEqual([
      { correlation_key: "retry-accept-key-980731", operation: "accept_order" },
    ]);
  } finally {
    await client.end();
    await setClock(null);
  }
}, 30_000);
