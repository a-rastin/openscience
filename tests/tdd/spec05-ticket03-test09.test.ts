import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Editing a Discount Code amount preserves the redemption deadline seconds", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-950309");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();

  try {
    const addPath = "/admin/wallet/discountcode/add/";
    const addPage = await fetchAdminPage(state, addPath, sessionid);
    const terms = {
      code: "DEADLINESECONDS",
      amount: "80",
      scope: "shop",
      deadline: "1405/08/10 12:34:56",
      version: "1",
      _save: "Save",
    };
    const created = await postAdminForm(state, addPath, sessionid, addPage, terms);
    expect(created.status).toBe(302);

    const readDiscount = async () => {
      const { rows } = await client.query(
        `SELECT id::int, amount, deadline FROM wallet_discountcode WHERE code = $1`,
        [terms.code],
      );
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    const original = await readDiscount();
    const deadline = new Date("2026-11-01T09:04:56Z");
    expect(original.deadline).toEqual(deadline);

    const changePath = `/admin/wallet/discountcode/${original.id}/change/`;
    const reopened = await fetchAdminPage(state, changePath, sessionid);
    expect(reopened.status).toBe(200);
    const renderedDeadline = reopened.html.match(
      /<input[^>]*name="deadline"[^>]*value="([^"]+)"/,
    )?.[1];
    expect(renderedDeadline).toBeDefined();

    const edited = await postAdminForm(state, changePath, sessionid, reopened, {
      ...terms,
      amount: "90",
      deadline: renderedDeadline!,
    });
    expect(edited.status).toBe(302);
    expect(await readDiscount()).toEqual({
      id: original.id,
      amount: 90,
      deadline,
    });
    expect(renderedDeadline).toBe("۱۴۰۵/۰۸/۱۰ ۱۲:۳۴:۵۶");
  } finally {
    await client.end();
  }
});
