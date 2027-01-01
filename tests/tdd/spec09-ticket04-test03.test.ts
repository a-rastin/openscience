import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Readiness commits its transition, notice and audit atomically, rolls back on notice enqueue failure, retries a later Telegram outage and deduplicates repeated or concurrent actions", async () => {
  const state = readHarnessState();
  const senderId = "990403";
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  const triggerName = "fail_ready_notice_990403";
  const functionName = "fail_ready_notice_fn_990403";
  try {
    const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
    });
    expect(control.status).toBe(200);
    const start = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        kind: "message",
        text: "/start",
      }),
    });
    expect(start.status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;

    const seedOrder = async (reference: string) => {
      const result = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Atomic readiness 990403', 'Researcher 990403',
                 'paper', 'accepted', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      const orderId = result.rows[0].id as number;
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', 400, 4)
         RETURNING id::int AS id`,
        [orderId],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'unpaid')`,
        [quote.rows[0].id],
      );
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2)`,
        [orderId, `archive-${reference}`],
      );
      return orderId;
    };

    const session = await createManagerSession("ready-manager-990403");
    const reference = "ready-atomic-990403";
    const orderId = await seedOrder(reference);
    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const page = await fetchAdminPage(state, readyPath, session);
    expect(page.status).toBe(200);

    const first = await postAdminForm(state, readyPath, session, page, {
      expected_version: "2",
      correlation_key: "ready-atomic-key-990403",
    });
    expect(first.status, first.html.slice(0, 500)).toBe(302);
    const replay = await postAdminForm(state, readyPath, session, page, {
      expected_version: "2",
      correlation_key: "ready-atomic-key-990403",
    });
    expect(replay.status, replay.html.slice(0, 500)).toBe(302);
    const freshKey = await postAdminForm(state, readyPath, session, page, {
      expected_version: "2",
      correlation_key: "ready-atomic-second-990403",
    });
    expect(freshKey.status).toBe(409);

    const atomicState = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $2) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'notification'
            AND payload->>'order_reference' = $3) AS notices,
         (SELECT u.username FROM audit_manageraction a
          JOIN auth_user u ON u.id = a.manager_id
          WHERE a.correlation_key = $2) AS username,
         (SELECT operation FROM audit_manageraction
          WHERE correlation_key = $2) AS operation,
         (SELECT before FROM audit_manageraction
          WHERE correlation_key = $2) AS before,
         (SELECT after FROM audit_manageraction
          WHERE correlation_key = $2) AS after`,
      [orderId, "ready-atomic-key-990403", reference],
    );
    expect(atomicState.rows[0]).toMatchObject({
      state: "ready_for_final_payment",
      audits: 1,
      notices: 1,
      username: "ready-manager-990403",
      operation: "mark_order_ready",
      before: { state: "accepted", version: 2 },
      after: {
        state: "ready_for_final_payment",
        version: 2,
        archive_reference: `archive-${reference}`,
      },
    });
    const serializedAudit = JSON.stringify(atomicState.rows[0]);
    expect(serializedAudit).not.toContain("Atomic readiness 990403");

    const failedReference = "ready-rollback-990403";
    const failedOrderId = await seedOrder(failedReference);
    await client.query(
      `CREATE OR REPLACE FUNCTION ${functionName}()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.payload->>'order_reference' = '${failedReference}' THEN
           RAISE EXCEPTION 'injected notice failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER ${triggerName}
       BEFORE INSERT ON outbox_outboxwork
       FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    const failedPath = `/admin/orders/order/${failedOrderId}/ready/`;
    const failedPage = await fetchAdminPage(state, failedPath, session);
    const failed = await postAdminForm(state, failedPath, session, failedPage, {
      expected_version: "2",
      correlation_key: "ready-rollback-key-990403",
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const rolledBack = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT version FROM orders_order WHERE id = $1) AS version,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $2) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE payload->>'order_reference' = $3) AS works`,
      [failedOrderId, "ready-rollback-key-990403", failedReference],
    );
    expect(rolledBack.rows).toEqual([
      { state: "accepted", version: 2, audits: 0, works: 0 },
    ]);
    await client.query(`DROP TRIGGER ${triggerName} ON outbox_outboxwork`);
    await client.query(`DROP FUNCTION ${functionName}()`);
    const retried = await postAdminForm(
      state,
      failedPath,
      session,
      await fetchAdminPage(state, failedPath, session),
      { expected_version: "2", correlation_key: "ready-rollback-key-990403" },
    );
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const retriedState = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $2) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'notification'
            AND payload->>'order_reference' = $3) AS notices`,
      [failedOrderId, "ready-rollback-key-990403", failedReference],
    );
    expect(retriedState.rows).toEqual([
      { state: "ready_for_final_payment", audits: 1, notices: 1 },
    ]);

    const noticeId = (
      await client.query(
        `SELECT id::int AS id FROM outbox_outboxwork
         WHERE work_type = 'notification'
           AND payload->>'order_reference' = $1`,
        [reference],
      )
    ).rows[0].id as number;
    await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "server_error" }),
    });
    const outage = await runOutbox(["worker", "--work-id", String(noticeId)]);
    expect(outage.code, outage.stderr).toBe(0);
    const afterOutage = await client.query(
      `SELECT status, attempt_count, failure_reason, completed_at, payload
       FROM outbox_outboxwork WHERE id = $1`,
      [noticeId],
    );
    expect(afterOutage.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 1,
      failure_reason: "telegram_server_error",
      completed_at: null,
    });
    await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "success" }),
    });
    const delivered = await runOutbox(["worker", "--work-id", String(noticeId)]);
    expect(delivered.code, delivered.stderr).toBe(0);
    const afterDelivery = await client.query(
      "SELECT status, completed_at, attempt_count FROM outbox_outboxwork WHERE id = $1",
      [noticeId],
    );
    expect(afterDelivery.rows[0]).toMatchObject({
      status: "completed",
      attempt_count: 2,
    });
    expect(afterDelivery.rows[0].completed_at).not.toBeNull();
    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.messages).toHaveLength(1);
    expect(telegram.messages[0].chatId).toBe(senderId);
    expect(String(telegram.messages[0].text)).toMatch(/[\u0600-\u06FF]/);
    expect(String(telegram.messages[0].text)).toContain(reference);

    const raceReference = "ready-race-990403";
    const raceOrderId = await seedOrder(raceReference);
    const racePath = `/admin/orders/order/${raceOrderId}/ready/`;
    const racePage = await fetchAdminPage(state, racePath, session);
    const [raceA, raceB] = await Promise.all([
      postAdminForm(state, racePath, session, racePage, {
        expected_version: "2",
        correlation_key: "ready-race-a-990403",
      }),
      postAdminForm(state, racePath, session, racePage, {
        expected_version: "2",
        correlation_key: "ready-race-b-990403",
      }),
    ]);
    expect([raceA.status, raceB.status].sort()).toEqual([302, 409]);
    const raceEffects = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key IN ($2, $3)) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'notification'
            AND payload->>'order_reference' = $4) AS notices`,
      [
        raceOrderId,
        "ready-race-a-990403",
        "ready-race-b-990403",
        raceReference,
      ],
    );
    expect(raceEffects.rows).toEqual([
      { state: "ready_for_final_payment", audits: 1, notices: 1 },
    ]);
  } finally {
    await client.query(`DROP TRIGGER IF EXISTS ${triggerName} ON outbox_outboxwork`);
    await client.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    await client.end();
  }
}, 120_000);
