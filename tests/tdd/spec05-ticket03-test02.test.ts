import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Issuing a thesis-writing-only Discount Code displays its deadline in Tehran Solar Hijri time, persists UTC and survives deadline removal", async () => {
  const state = readHarnessState();
  const username = "manager-950302";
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
    const offering = await client.query(
      `SELECT id::int AS id FROM catalog_offering WHERE key = 'thesis'`,
    );
    expect(offering.rows).toHaveLength(1);
    const thesisId = offering.rows[0].id as number;

    const addPath = "/admin/wallet/discountcode/add/";
    const addPage = await fetchAdminPage(state, addPath, sessionid);
    expect(addPage.status, addPage.html.slice(0, 500)).toBe(200);

    const created = await postAdminForm(state, addPath, sessionid, addPage, {
      code: "THESIS80",
      amount: "80",
      scope: "selected",
      offering_scope: String(thesisId),
      deadline: "۱۴۰۴/۰۱/۰۱ ۰۰:۳۰",
      version: "1",
      _save: "Save",
    });
    expect(created.status, created.html.slice(0, 500)).toBe(302);

    const saved = await client.query(
      `SELECT id::int AS id, code, amount, version,
              to_char(deadline AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deadline_utc
       FROM wallet_discountcode WHERE code = $1`,
      ["THESIS80"],
    );
    expect(saved.rows).toHaveLength(1);
    const discount = saved.rows[0];
    expect(discount.amount).toBe(80);
    expect(discount.deadline_utc).toBe("2025-03-20T21:00:00Z");
    expect(discount.version).toBe(1);

    const scope = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1`,
      [discount.id],
    );
    expect(scope.rows.map((row) => row.key)).toEqual(["thesis"]);

    const changePath = `/admin/wallet/discountcode/${discount.id}/change/`;
    const reopened = await fetchAdminPage(state, changePath, sessionid);
    expect(reopened.status, reopened.html.slice(0, 500)).toBe(200);
    expect(reopened.html).toContain('value="۱۴۰۴/۰۱/۰۱ ۰۰:۳۰"');
    expect(reopened.html).toContain('<option value="selected" selected>');
    expect(reopened.html).toMatch(
      new RegExp(
        `<input[^>]*name="offering_scope"[^>]*value="${thesisId}"[^>]*checked`,
      ),
    );

    const cleared = await postAdminForm(state, changePath, sessionid, reopened, {
      code: "THESIS80",
      amount: "80",
      scope: "selected",
      offering_scope: String(thesisId),
      deadline: "",
      version: "1",
      _save: "Save",
    });
    expect(cleared.status, cleared.html.slice(0, 500)).toBe(302);

    const reloaded = await client.query(
      `SELECT amount, deadline, version
       FROM wallet_discountcode WHERE id = $1`,
      [discount.id],
    );
    expect(reloaded.rows[0]).toEqual({
      amount: 80,
      deadline: null,
      version: 2,
    });
    const scopeAfter = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1`,
      [discount.id],
    );
    expect(scopeAfter.rows.map((row) => row.key)).toEqual(["thesis"]);

    const afterReload = await fetchAdminPage(state, changePath, sessionid);
    expect(afterReload.status, afterReload.html.slice(0, 500)).toBe(200);
    expect(afterReload.html).not.toContain("۱۴۰۴/۰۱/۰۱ ۰۰:۳۰");
    const deadlineInput =
      afterReload.html.match(/<input[^>]*name="deadline"[^>]*>/)?.[0] ?? "";
    expect(deadlineInput).not.toBe("");
    expect(deadlineInput).not.toContain("value=");
  } finally {
    await client.end();
  }
}, 30_000);
