import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Racing a title edit against acceptance requires fresh review when the edit wins and locks the title when acceptance wins", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const lockClient = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  await lockClient.connect();
  try {
    const session = await createManagerSession("accept-race-manager-980703");

    const editWins = await seedReviewOrder(client, state, "980721", "race-edit", 425);
    await editWins.checkout();
    const editWinsPath = `/admin/orders/order/${editWins.orderId}/accept/`;
    const editWinsPage = await fetchAdminPage(state, editWinsPath, session);
    expect(editWinsPage.status).toBe(200);

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE id = $1 FOR UPDATE",
      [editWins.orderId],
    );
    const editFirst = editWins.update({
      kind: "callback",
      text: `edit_title:${editWins.reference}:1`,
      title: "عنوان برنده ویرایش ۹۸۰۷۲۱",
      retry_key: "race-edit-wins-980721",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const acceptSecond = postAdminForm(state, editWinsPath, session, editWinsPage, {
      expected_version: "1",
      correlation_key: "race-edit-loses-980721",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("ROLLBACK");
    const [editResult, acceptResult] = await Promise.all([
      editFirst,
      acceptSecond,
    ]);
    expect(editResult.status).toBe(200);
    expect(editResult.body.order).toMatchObject({
      reference: editWins.reference,
      title: "عنوان برنده ویرایش ۹۸۰۷۲۱",
      version: 2,
    });
    expect(acceptResult.status).toBe(409);
    expect(acceptResult.html).toContain("Latest version is 2");
    expect(acceptResult.html).toContain("عنوان برنده ویرایش ۹۸۰۷۲۱");

    const afterEditWins = await client.query(
      `SELECT state, version, title, accepted_at, due_at
       FROM orders_order WHERE id = $1`,
      [editWins.orderId],
    );
    expect(afterEditWins.rows).toEqual([
      {
        state: "awaiting_review",
        version: 2,
        title: "عنوان برنده ویرایش ۹۸۰۷۲۱",
        accepted_at: null,
        due_at: null,
      },
    ]);
    const editAudit = await client.query(
      "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_id = $1",
      [String(editWins.orderId)],
    );
    expect(editAudit.rows).toEqual([{ count: 0 }]);

    const freshAccept = await postAdminForm(
      state,
      editWinsPath,
      session,
      editWinsPage,
      {
        expected_version: "2",
        correlation_key: "race-edit-fresh-review-980721",
      },
    );
    expect(freshAccept.status).toBe(302);
    const acceptedAfterReview = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [editWins.orderId],
    );
    expect(acceptedAfterReview.rows).toEqual([
      { state: "accepted", version: 3 },
    ]);

    const acceptWins = await seedReviewOrder(client, state, "980722", "race-accept", 425);
    await acceptWins.checkout();
    const acceptWinsPath = `/admin/orders/order/${acceptWins.orderId}/accept/`;
    const acceptWinsPage = await fetchAdminPage(state, acceptWinsPath, session);
    expect(acceptWinsPage.status).toBe(200);

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE id = $1 FOR UPDATE",
      [acceptWins.orderId],
    );
    const acceptFirst = postAdminForm(
      state,
      acceptWinsPath,
      session,
      acceptWinsPage,
      {
        expected_version: "1",
        correlation_key: "race-accept-wins-980722",
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const editSecond = acceptWins.update({
      kind: "callback",
      text: `edit_title:${acceptWins.reference}:1`,
      title: "عنوان دیر ۹۸۰۷۲۲",
      retry_key: "race-accept-wins-edit-980722",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("ROLLBACK");
    const [accepted, rejectedEdit] = await Promise.all([
      acceptFirst,
      editSecond,
    ]);
    expect(accepted.status).toBe(302);
    expect(rejectedEdit.status).toBe(409);
    expect(rejectedEdit.body.reason).toBe("title_locked");

    const afterAcceptWins = await client.query(
      `SELECT state, version, title, accepted_at IS NOT NULL AS accepted, due_at IS NOT NULL AS due
       FROM orders_order WHERE id = $1`,
      [acceptWins.orderId],
    );
    expect(afterAcceptWins.rows).toEqual([
      {
        state: "accepted",
        version: 2,
        title: "Title race-accept",
        accepted: true,
        due: true,
      },
    ]);
    const acceptAudit = await client.query(
      "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_id = $1",
      [String(acceptWins.orderId)],
    );
    expect(acceptAudit.rows).toEqual([{ count: 1 }]);
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
}, 30_000);
