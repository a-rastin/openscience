import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Only one Manager can issue case variants of a Discount Code concurrently", async () => {
  const state = readHarnessState();
  const path = "/admin/wallet/discountcode/add/";
  const codes = ["RACE80", "race80"];
  const managers = await Promise.all(codes.map(async (code, index) => {
    const session = await createManagerSession(`discount-race-manager-${index}`);
    const page = await fetchAdminPage(state, path, session);
    expect(page.status).toBe(200);
    return { code, session, page };
  }));
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();

  try {
    await client.query("BEGIN");
    // Let both requests finish their duplicate checks before either can write.
    await client.query("LOCK TABLE wallet_discountcode IN SHARE MODE");
    const submissions = Promise.all(managers.map(({ code, session, page }) =>
      postAdminForm(state, path, session, page, {
        code,
        amount: "80",
        scope: "shop",
        deadline: "",
        version: "1",
        _save: "Save",
      }),
    ));
    try {
      await expect.poll(async () => {
        const { rowCount } = await client.query(
          `SELECT pid FROM pg_locks
           WHERE relation = 'wallet_discountcode'::regclass
             AND mode = 'RowExclusiveLock' AND NOT granted`,
        );
        return rowCount;
      }, { timeout: 5000 }).toBe(2);
    } finally {
      await client.query("COMMIT");
      await submissions;
    }

    const { rows } = await client.query(
      `SELECT code, amount FROM wallet_discountcode WHERE UPPER(code) = $1`,
      [codes[0]],
    );
    expect(rows).toHaveLength(1);
    expect(codes).toContain(rows[0].code);
    expect(rows[0].amount).toBe(80);

    const responses = await submissions;
    expect(responses.map(({ status }) => status).sort()).toEqual([302, 409]);
    expect(responses.find(({ status }) => status === 409)?.html).toContain(
      "a Discount Code with this code already exists",
    );
  } finally {
    await client.end();
  }
}, 30_000);
