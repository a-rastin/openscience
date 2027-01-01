import pg from "pg";
import { expect, test } from "vitest";
import {
  cookieValue,
  createManagerAccount,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { totpCode } from "../harness/mfa";
import { readHarnessState } from "../harness/state";

test("Price edits, Order decisions and recovery actions are traced by correlation key and identical retries commit once", async () => {
  const state = readHarnessState();
  const now = "2026-10-01T12:00:00Z";
  await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now }),
  });
  const username = "audit-trace-manager-110202";
  const password = "audit trace manager password";
  const secret = "JBSWY3DPEHPK3PXP";
  const { userId } = await createManagerAccount(username, password, secret);
  const loginPage = await fetchAdminPage(state, "/admin/login/");
  const passwordStep = await postAdminForm(
    state,
    "/admin/login/",
    undefined,
    loginPage,
    { username, password },
  );
  const pendingSession = cookieValue(passwordStep.setCookies, "sessionid");
  const mfaPage = await fetchAdminPage(state, "/admin/mfa/", pendingSession);
  const verified = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: totpCode(secret, Date.parse(now)) },
  );
  expect(verified.status).toBe(302);
  const sessionid =
    cookieValue(verified.setCookies, "sessionid") || pendingSession;

  const client = new pg.Client({ ...state.database });
  await client.connect();
  let rateId: number | undefined;
  let original: Record<string, number> | undefined;
  let orderId: number | undefined;
  try {
    const rateRow = (
      await client.query(
        `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
                r.standard_days, r.rush_days, r.version
         FROM catalog_rate r
         JOIN catalog_offering o ON o.id = r.offering_id
         JOIN catalog_degree d ON d.id = r.degree_id
         WHERE o.key = 'thesis' AND d.key = 'phd'`,
      )
    ).rows[0];
    rateId = rateRow.id;
    original = {
      base_price: rateRow.base_price,
      rush_surcharge: rateRow.rush_surcharge,
      standard_days: rateRow.standard_days,
      rush_days: rateRow.rush_days,
      version: rateRow.version,
    };
    const ratePath = `/admin/catalog/rate/${rateId}/change/`;
    const ratePage = await fetchAdminPage(state, ratePath, sessionid);
    expect(ratePage.status).toBe(200);
    const rateFields = {
      base_price: "3300",
      rush_surcharge: "1000",
      standard_days: "20",
      rush_days: "6",
      version: String(original.version),
      correlation_key: "rate-trace-110202",
      reason: "Pricing review",
      _save: "Save",
    };
    expect(
      (await postAdminForm(state, ratePath, sessionid, ratePage, rateFields))
        .status,
    ).toBe(302);
    expect(
      (await postAdminForm(state, ratePath, sessionid, ratePage, rateFields))
        .status,
    ).toBe(302);
    const rateActions = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id, operation,
              correlation_key, reason, created_at, "before", "after"
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["rate-trace-110202"],
    );
    expect(rateActions.rows).toHaveLength(1);
    expect(rateActions.rows[0]).toMatchObject({
      manager_id: userId,
      target_type: "rate",
      target_id: String(rateId),
      operation: "update_rate",
      correlation_key: "rate-trace-110202",
      reason: "Pricing review",
      before: {
        base_price: original.base_price,
        rush_surcharge: original.rush_surcharge,
        standard_days: original.standard_days,
        rush_days: original.rush_days,
      },
      after: {
        base_price: 3300,
        rush_surcharge: 1000,
        standard_days: 20,
        rush_days: 6,
      },
    });
    expect(rateActions.rows[0].created_at).not.toBeNull();
    const rateAfter = await client.query(
      "SELECT version FROM catalog_rate WHERE id = $1",
      [rateId],
    );
    expect(rateAfter.rows[0].version).toBe(original.version + 1);

    const customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES ($1, $2) RETURNING id::int AS id`,
        [
          110202,
          "Distinctive Customer 110202 secret110202@example.com",
        ],
      )
    ).rows[0].id as number;
    const reference = "order-trace-110202";
    const title =
      "Distinctive Research Title 110202 secret110202@example.com";
    const researcher = "Distinctive Researcher 110202";
    orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, $3, $4, 'thesis_proposal', 'awaiting_review', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId, reference, title, researcher],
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
    const acceptPath = `/admin/orders/order/${orderId}/accept/`;
    const acceptPage = await fetchAdminPage(state, acceptPath, sessionid);
    expect(acceptPage.status).toBe(200);
    const acceptFields = {
      expected_version: "1",
      correlation_key: "order-accept-110202",
      reason: "Reviewed version",
    };
    expect(
      (
        await postAdminForm(
          state,
          acceptPath,
          sessionid,
          acceptPage,
          acceptFields,
        )
      ).status,
    ).toBe(302);
    expect(
      (
        await postAdminForm(
          state,
          acceptPath,
          sessionid,
          acceptPage,
          acceptFields,
        )
      ).status,
    ).toBe(302);
    const orderActions = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id, operation,
              correlation_key, reason, created_at, "before", "after"
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["order-accept-110202"],
    );
    expect(orderActions.rows).toHaveLength(1);
    const orderAction = orderActions.rows[0];
    expect(orderAction).toMatchObject({
      manager_id: userId,
      target_type: "order",
      target_id: String(orderId),
      operation: "accept_order",
      correlation_key: "order-accept-110202",
      reason: "Reviewed version",
      before: {
        state: "awaiting_review",
        version: 1,
        order_reference: reference,
      },
      after: {
        state: "accepted",
        version: 2,
        order_reference: reference,
      },
    });
    expect(orderAction.created_at).not.toBeNull();
    const orderSerialized = JSON.stringify({
      before: orderAction.before,
      after: orderAction.after,
    });
    for (const forbidden of [
      title,
      researcher,
      "Distinctive Customer 110202",
      "secret110202@example.com",
    ]) {
      expect(orderSerialized).not.toContain(forbidden);
    }
    const acceptedOrder = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(acceptedOrder.rows[0]).toMatchObject({
      state: "accepted",
      version: 2,
    });

    const documentId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'source', TRUE, 1) RETURNING id::int AS id`,
        [orderId, "trace-document-110202"],
      )
    ).rows[0].id as number;
    const workId = (
      await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('document_mirror', 'exhausted', $1, 1, $2::jsonb, 3, 0,
                 NOW(), 'telegram_server_error', NOW())
         RETURNING id::int AS id`,
        [
          "document_mirror:trace-document-110202",
          JSON.stringify({
            order_reference: reference,
            document_reference: "trace-document-110202",
            version: 1,
            purpose: "source",
          }),
        ],
      )
    ).rows[0].id as number;
    const mirrorId = (
      await client.query(
        `INSERT INTO orders_documentmirror
           (file_reference_id, work_id, channel_id, message_id, created_at)
         VALUES ($1, $2, '', NULL, NOW()) RETURNING id::int AS id`,
        [documentId, workId],
      )
    ).rows[0].id as number;
    const retryPath = `/admin/orders/documentmirror/${mirrorId}/retry/`;
    const retryPage = await fetchAdminPage(state, retryPath, sessionid);
    expect(retryPage.status).toBe(200);
    const retryFields = {
      correlation_key: "mirror-retry-110202",
      reason: "Recover staff copy",
    };
    expect(
      (
        await postAdminForm(
          state,
          retryPath,
          sessionid,
          retryPage,
          retryFields,
        )
      ).status,
    ).toBe(302);
    expect(
      (
        await postAdminForm(
          state,
          retryPath,
          sessionid,
          retryPage,
          retryFields,
        )
      ).status,
    ).toBe(302);
    const retryActions = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id, operation,
              correlation_key, reason, created_at, "before", "after"
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["mirror-retry-110202"],
    );
    expect(retryActions.rows).toHaveLength(1);
    expect(retryActions.rows[0]).toMatchObject({
      manager_id: userId,
      target_type: "document_mirror",
      target_id: String(mirrorId),
      operation: "retry_document_mirror",
      correlation_key: "mirror-retry-110202",
      reason: "Recover staff copy",
      before: {
        status: "exhausted",
        attempt_count: 3,
        failure_reason: "telegram_server_error",
      },
      after: { status: "pending", attempt_count: 0 },
    });
    expect(retryActions.rows[0].created_at).not.toBeNull();
    const mirrorWork = await client.query(
      "SELECT status, attempt_count FROM outbox_outboxwork WHERE id = $1",
      [workId],
    );
    expect(mirrorWork.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 0,
    });
  } finally {
    if (rateId !== undefined && original) {
      await client
        .query(
          `UPDATE catalog_rate
           SET base_price = $1, rush_surcharge = $2, standard_days = $3,
               rush_days = $4, version = $5
           WHERE id = $6`,
          [
            original.base_price,
            original.rush_surcharge,
            original.standard_days,
            original.rush_days,
            original.version,
            rateId,
          ],
        )
        .catch(() => {});
    }
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key IN ($1, $2, $3)`,
        ["rate-trace-110202", "order-accept-110202", "mirror-retry-110202"],
      )
      .catch(() => {});
    if (orderId !== undefined) {
      await client
        .query(
          "DELETE FROM outbox_outboxwork WHERE effect_key = $1",
          ["document_mirror:trace-document-110202"],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
    await client
      .query("DELETE FROM access_customer WHERE telegram_id = 110202")
      .catch(() => {});
    await client.end();
  }
}, 30_000);
