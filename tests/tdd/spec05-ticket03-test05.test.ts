import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("An authorized edit retains the Discount Code identity and a stale edit is rejected with the current terms", async () => {
  const state = readHarnessState();
  const username = "manager-950305";
  const sessionid = await createManagerSession(username);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  try {
    const offerings = await client.query(
      `SELECT id::int AS id, key FROM catalog_offering
       WHERE key IN ('thesis', 'paper') ORDER BY key`,
    );
    const ids = Object.fromEntries(
      offerings.rows.map((row) => [row.key, row.id as number]),
    );

    const addPath = "/admin/wallet/discountcode/add/";
    const addPage = await fetchAdminPage(state, addPath, sessionid);
    const created = await postAdminForm(state, addPath, sessionid, addPage, {
      code: "EDIT30",
      amount: "30",
      scope: "shop",
      deadline: "",
      version: "1",
      _save: "Save",
    });
    expect(created.status, created.html.slice(0, 500)).toBe(302);

    const saved = await client.query(
      `SELECT id::int AS id, version FROM wallet_discountcode
       WHERE code = 'EDIT30'`,
    );
    const discountId = saved.rows[0].id as number;
    expect(saved.rows[0].version).toBe(1);

    const changePath = `/admin/wallet/discountcode/${discountId}/change/`;
    const stalePage = await fetchAdminPage(state, changePath, sessionid);
    expect(stalePage.status, stalePage.html.slice(0, 500)).toBe(200);

    const edited = await postAdminForm(state, changePath, sessionid, stalePage, {
      code: "EDIT30",
      amount: "45",
      scope: "selected",
      offering_scope: [String(ids.paper), String(ids.thesis)],
      deadline: "۱۴۰۴/۰۲/۱۰ ۰۹:۰۰",
      version: "1",
      _save: "Save",
    });
    expect(edited.status, edited.html.slice(0, 500)).toBe(302);

    const afterEdit = await client.query(
      `SELECT id::int AS id, code, amount, version,
              to_char(deadline AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deadline_utc
       FROM wallet_discountcode WHERE id = $1`,
      [discountId],
    );
    expect(afterEdit.rows).toEqual([
      {
        id: discountId,
        code: "EDIT30",
        amount: 45,
        version: 2,
        deadline_utc: "2025-04-30T05:30:00Z",
      },
    ]);
    const scope = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1 ORDER BY o.key`,
      [discountId],
    );
    expect(scope.rows.map((row) => row.key)).toEqual(["paper", "thesis"]);
    const identity = await client.query(
      `SELECT count(*)::int AS count FROM wallet_discountcode WHERE code = 'EDIT30'`,
    );
    expect(identity.rows[0].count).toBe(1);

    const stale = await postAdminForm(state, changePath, sessionid, stalePage, {
      code: "EDIT30",
      amount: "60",
      scope: "shop",
      deadline: "",
      version: "1",
      _save: "Save",
    });
    expect(stale.status, stale.html.slice(0, 500)).toBe(409);
    expect(stale.html).toContain("45");
    expect(stale.html).toContain("۱۴۰۴/۰۲/۱۰ ۰۹:۰۰");
    expect(stale.html).toContain("paper");
    expect(stale.html).toContain("thesis");

    const unchanged = await client.query(
      `SELECT id::int AS id, code, amount, version,
              to_char(deadline AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deadline_utc
       FROM wallet_discountcode WHERE id = $1`,
      [discountId],
    );
    expect(unchanged.rows).toEqual(afterEdit.rows);
    const scopeUnchanged = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1 ORDER BY o.key`,
      [discountId],
    );
    expect(scopeUnchanged.rows.map((row) => row.key)).toEqual([
      "paper",
      "thesis",
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
