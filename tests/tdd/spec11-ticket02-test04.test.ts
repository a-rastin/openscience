import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Direct, bulk and forged edits to audit and financial history or lifecycle flags are blocked while authorized actions still work", async () => {
  const state = readHarnessState();
  const username = "protect-manager-110204";
  const sessionid = await createManagerSession(username);
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  let grantId: number | undefined;
  let orderId: number | undefined;
  try {
    const managerId = (
      await client.query("SELECT id::int AS id FROM auth_user WHERE username = $1", [
        username,
      ])
    ).rows[0].id as number;
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110204, 'Protection Customer 110204') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    grantId = (
      await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'protect-grant-110204', 100, '[]'::jsonb, NOW())
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    const ledgerId = (
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, 100, NOW()) RETURNING id::int AS id`,
        [customerId, grantId],
      )
    ).rows[0].id as number;
    const auditId = (
      await client.query(
        `INSERT INTO audit_manageraction
           (manager_id, target_type, target_id, operation, correlation_key,
            reason, "before", "after", created_at)
         VALUES ($1, 'rate', '999999', 'update_rate', 'protect-audit-110204',
                 '', '{}'::jsonb, '{}'::jsonb, NOW())
         RETURNING id::int AS id`,
        [managerId],
      )
    ).rows[0].id as number;
    const reference = "protect-order-110204";
    orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Protection Order', 'Researcher', 'thesis_proposal',
                 'awaiting_review', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId, reference],
      )
    ).rows[0].id as number;
    const quoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
        [orderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'paid')`,
      [quoteId],
    );

    const dashboard = await fetchAdminPage(state, "/admin/", sessionid);
    expect(dashboard.status).toBe(200);
    expect(dashboard.csrfToken).toBeTruthy();

    const auditAdd = await fetchAdminPage(
      state,
      "/admin/audit/manageraction/add/",
      sessionid,
    );
    expect(auditAdd.status).toBe(403);
    const auditChange = await postAdminForm(
      state,
      `/admin/audit/manageraction/${auditId}/change/`,
      sessionid,
      dashboard,
      { operation: "tampered", _save: "Save" },
    );
    expect(auditChange.status).toBe(403);
    const auditDelete = await postAdminForm(
      state,
      `/admin/audit/manageraction/${auditId}/delete/`,
      sessionid,
      dashboard,
      { post: "yes" },
    );
    expect(auditDelete.status).toBe(403);
    const auditBulk = await postAdminForm(
      state,
      "/admin/audit/manageraction/",
      sessionid,
      dashboard,
      {
        action: "delete_selected",
        _selected_action: String(auditId),
        post: "yes",
      },
    );
    expect([200, 302, 400, 403]).toContain(auditBulk.status);
    const auditRow = await client.query(
      "SELECT operation FROM audit_manageraction WHERE id = $1",
      [auditId],
    );
    expect(auditRow.rows).toEqual([{ operation: "update_rate" }]);

    const ledgerAdd = await fetchAdminPage(
      state,
      "/admin/wallet/walletledgerentry/add/",
      sessionid,
    );
    expect(ledgerAdd.status).toBe(403);
    const ledgerChange = await postAdminForm(
      state,
      `/admin/wallet/walletledgerentry/${ledgerId}/change/`,
      sessionid,
      dashboard,
      { amount: "999", _save: "Save" },
    );
    expect(ledgerChange.status).toBe(403);
    const ledgerDelete = await postAdminForm(
      state,
      `/admin/wallet/walletledgerentry/${ledgerId}/delete/`,
      sessionid,
      dashboard,
      { post: "yes" },
    );
    expect(ledgerDelete.status).toBe(403);
    const ledgerBulk = await postAdminForm(
      state,
      "/admin/wallet/walletledgerentry/",
      sessionid,
      dashboard,
      {
        action: "delete_selected",
        _selected_action: String(ledgerId),
        post: "yes",
      },
    );
    expect([200, 302, 400, 403]).toContain(ledgerBulk.status);
    const ledgerRow = await client.query(
      "SELECT amount FROM wallet_walletledgerentry WHERE id = $1",
      [ledgerId],
    );
    expect(ledgerRow.rows).toEqual([{ amount: 100 }]);

    const orderChange = await postAdminForm(
      state,
      `/admin/orders/order/${orderId}/change/`,
      sessionid,
      dashboard,
      {
        state: "delivered",
        version: "99",
        title: "Tampered title",
        _save: "Save",
      },
    );
    expect(orderChange.status).toBe(403);
    const orderDelete = await postAdminForm(
      state,
      `/admin/orders/order/${orderId}/delete/`,
      sessionid,
      dashboard,
      { post: "yes" },
    );
    expect(orderDelete.status).toBe(403);
    const orderBulk = await postAdminForm(
      state,
      "/admin/orders/order/",
      sessionid,
      dashboard,
      {
        action: "delete_selected",
        _selected_action: String(orderId),
        post: "yes",
      },
    );
    expect([200, 302, 400, 403]).toContain(orderBulk.status);
    const orderRow = await client.query(
      "SELECT state, version, title FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderRow.rows).toEqual([
      {
        state: "awaiting_review",
        version: 1,
        title: "Protection Order",
      },
    ]);

    const discountAdd = await fetchAdminPage(
      state,
      "/admin/wallet/discountcode/add/",
      sessionid,
    );
    expect(discountAdd.status).toBe(200);

    const acceptPath = `/admin/orders/order/${orderId}/accept/`;
    const acceptPage = await fetchAdminPage(state, acceptPath, sessionid);
    expect(acceptPage.status).toBe(200);
    const accepted = await postAdminForm(
      state,
      acceptPath,
      sessionid,
      acceptPage,
      {
        expected_version: "1",
        correlation_key: "protect-order-accept-110204",
        reason: "Authorized acceptance",
        manager_id: "999999",
        actor: "forged-manager",
      },
    );
    expect(accepted.status, accepted.html.slice(0, 500)).toBe(302);
    const acceptedOrder = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(acceptedOrder.rows[0]).toMatchObject({
      state: "accepted",
      version: 2,
    });
    const action = await client.query(
      `SELECT manager_id::int AS manager_id, operation, reason
       FROM audit_manageraction
       WHERE correlation_key = 'protect-order-accept-110204'`,
    );
    expect(action.rows).toHaveLength(1);
    expect(action.rows[0]).toEqual({
      manager_id: managerId,
      operation: "accept_order",
      reason: "Authorized acceptance",
    });
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key IN ('protect-audit-110204',
                                   'protect-order-accept-110204')`,
      )
      .catch(() => {});
    if (orderId !== undefined) {
      await client
        .query(
          "DELETE FROM payments_paymentobligation WHERE quote_id IN (SELECT id FROM quotes_quote WHERE order_id = $1)",
          [orderId],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_quote WHERE order_id = $1", [orderId])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query(
          "DELETE FROM wallet_walletledgerentry WHERE customer_id = $1",
          [customerId],
        )
        .catch(() => {});
      if (grantId !== undefined) {
        await client
          .query("DELETE FROM wallet_walletgrant WHERE id = $1", [grantId])
          .catch(() => {});
      }
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
  }
}, 30_000);
