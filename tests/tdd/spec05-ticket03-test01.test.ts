import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A signed-in Manager issues a shop-wide 100-Star Discount Code without a deadline and reopens its terms", async () => {
  const state = readHarnessState();
  const username = "manager-950301";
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
    const addPath = "/admin/wallet/discountcode/add/";
    const page = await fetchAdminPage(state, addPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    for (const field of [
      "code",
      "amount",
      "scope",
      "offering_scope",
      "deadline",
      "version",
    ]) {
      expect(page.html).toContain(`name="${field}"`);
    }

    const response = await postAdminForm(state, addPath, sessionid, page, {
      code: "WELCOME100",
      amount: "100",
      scope: "shop",
      deadline: "",
      version: "1",
      _save: "Save",
    });
    expect(response.status, response.html.slice(0, 500)).toBe(302);

    const saved = await client.query(
      `SELECT id::int AS id, code, amount, deadline, version
       FROM wallet_discountcode WHERE code = $1`,
      ["WELCOME100"],
    );
    expect(saved.rows).toHaveLength(1);
    const discount = saved.rows[0];
    expect(discount.code).toBe("WELCOME100");
    expect(discount.amount).toBe(100);
    expect(discount.deadline).toBeNull();
    expect(discount.version).toBe(1);

    const scope = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1`,
      [discount.id],
    );
    expect(scope.rows).toEqual([]);

    const changePath = `/admin/wallet/discountcode/${discount.id}/change/`;
    const reopened = await fetchAdminPage(state, changePath, sessionid);
    expect(reopened.status, reopened.html.slice(0, 500)).toBe(200);
    expect(reopened.html).toContain('value="WELCOME100"');
    expect(reopened.html).toContain('value="100"');
    expect(reopened.html).toContain('<option value="shop" selected>');
    const deadlineInput =
      reopened.html.match(/<input[^>]*name="deadline"[^>]*>/)?.[0] ?? "";
    expect(deadlineInput).not.toBe("");
    expect(deadlineInput).not.toContain("value=\"1404");
    expect(deadlineInput).not.toContain("value=\"۱۴۰۴");
  } finally {
    await client.end();
  }
}, 30_000);
