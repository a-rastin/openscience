import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Manual readiness retry records the Manager and correlation key without changing installments or delivery evidence", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110807");
  const customerId = "110807";
  const reference = "ready-retry-110807";
  const effectKey = `notification:order_ready:${reference}`;
  const retryKey = "retry-readiness-110807";
  const now = "2027-01-02T10:00:00Z";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let orderId: number | undefined;
  let workId: number | undefined;
  const control = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await control("PUT", "/__control", {});
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        kind: "message",
        text: "/start",
      }),
    });
    expect(response.status).toBe(200);
    const customer = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [customerId],
      )
    ).rows[0];
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering,
          intake_completed, version)
       VALUES ($1, $2, 'Readiness retry order', 'Researcher', 'accepted',
               'thesis_proposal', TRUE, 2)
       RETURNING id::int AS id`,
      [customer.id, reference],
    );
    orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 850, 10)
       RETURNING id::int AS id`,
      [orderId],
    );
    const deposit = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'paid')
       RETURNING id::int AS id`,
      [quote.rows[0].id],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'final_payment', 425, 'paid')`,
      [quote.rows[0].id],
    );
    const attempt = await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, purpose, obligation_id, reference, amount_due,
          credit_applied, external_amount, currency, status,
          approval_identity, approval_delivery, release_document_reference,
          expires_at, created_at, updated_at)
       VALUES ($1, 'deposit', $2, 'ready-attempt-110807', 425, 0, 425,
               'XTR', 'settled', '', '', '', $3, NOW(), NOW())
       RETURNING id::int AS id`,
      [customer.id, deposit.rows[0].id, "2027-01-02T10:30:00Z"],
    );
    await client.query(
      `INSERT INTO payments_paymentreceipt
         (customer_id, obligation_id, attempt_id, purpose, currency, amount,
          credit_applied, invoice_payload, telegram_payment_charge_id,
          provider_payment_charge_id, evidence, created_at)
       VALUES ($1, $2, $3, 'deposit', 'XTR', 425, 0, 'ready-payload-110807',
               'ready-charge-110807', '', '{"ok":true}'::jsonb, NOW())`,
      [customer.id, deposit.rows[0].id, attempt.rows[0].id],
    );
    const archive = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [orderId, "ready-archive-110807"],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at, created_at)
       VALUES ($1, $2, 2, $3, 77, $4, NOW())`,
      [orderId, archive.rows[0].id, Number(customerId), now],
    );

    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, sessionid);
    expect(readyPage.status, readyPage.html.slice(0, 500)).toBe(200);
    const ready = await postAdminForm(state, readyPath, sessionid, readyPage, {
      expected_version: "2",
      correlation_key: "ready-110807",
      reason: "Mark order ready",
    });
    expect(ready.status, ready.html.slice(0, 500)).toBe(302);
    const workRow = (
      await client.query(
        `SELECT id::int AS id, payload
         FROM outbox_outboxwork WHERE effect_key = $1`,
        [effectKey],
      )
    ).rows[0];
    workId = workRow.id as number;
    const noticeText = workRow.payload.text as string;
    await client.query(
      "UPDATE outbox_outboxwork SET next_retry_at = $2 WHERE id = $1",
      [workId, now],
    );
    await control("PUT", "/__control/clock", { now });
    await control("PUT", "/__control/telegram", { mode: "server_error" });
    let attemptNow = now;
    for (let attemptCount = 1; attemptCount <= 3; attemptCount += 1) {
      await control("PUT", "/__control/clock", { now: attemptNow });
      const worker = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(worker.code, worker.stderr).toBe(0);
      const row = (
        await client.query(
          `SELECT status, next_retry_at
           FROM outbox_outboxwork WHERE id = $1`,
          [workId],
        )
      ).rows[0];
      if (attemptCount < 3) {
        attemptNow = new Date(row.next_retry_at).toISOString();
      }
    }
    const exhausted = (
      await client.query(
        "SELECT status, attempt_count, effect_key FROM outbox_outboxwork WHERE id = $1",
        [workId],
      )
    ).rows[0];
    expect(exhausted).toEqual({
      status: "exhausted",
      attempt_count: 3,
      effect_key: effectKey,
    });

    const snapshot = async () => {
      const tables = await client.query(
        `SELECT
           (SELECT state || ':' || version FROM orders_order WHERE id = $1) AS order_state,
           (SELECT option || ':' || total || ':' || duration FROM quotes_quote WHERE order_id = $1) AS quote,
           (SELECT json_agg(json_build_array(kind, amount, status) ORDER BY id)
              FROM payments_paymentobligation
              WHERE quote_id = (SELECT id FROM quotes_quote WHERE order_id = $1)) AS obligations,
           (SELECT reference || ':' || status || ':' || amount_due || ':' || external_amount
              FROM payments_paymentattempt WHERE customer_id = $2) AS attempt,
           (SELECT amount || ':' || invoice_payload || ':' || telegram_payment_charge_id || ':' || evidence::text
              FROM payments_paymentreceipt WHERE customer_id = $2) AS receipt,
           (SELECT json_agg(json_build_array(version, recipient_telegram_id, message_id, sent_at) ORDER BY id)
              FROM orders_deliverysend WHERE order_id = $1) AS delivery_evidence,
           (SELECT message || ':' || COALESCE(scheduled_at::text, '') || ':' ||
                   readiness_enabled || ':' || readiness_recipient || ':' || version
              FROM outbox_notificationpolicy WHERE id = 1) AS policy`,
        [orderId, customer.id],
      );
      return tables.rows[0];
    };
    const before = await snapshot();
    const retryPath = `/admin/outbox/outboxwork/${workId}/retry-notification/`;
    const retryPage = await fetchAdminPage(state, retryPath, sessionid);
    expect(retryPage.status, retryPage.html.slice(0, 500)).toBe(200);
    const retried = await postAdminForm(state, retryPath, sessionid, retryPage, {
      correlation_key: retryKey,
      reason: "Manual recovery for customer@example.com token=secret-value",
    });
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const audit = (
      await client.query(
        `SELECT u.username, a.target_type, a.target_id, a.operation,
                a.correlation_key, a.reason, a.before, a.after
         FROM audit_manageraction a
         JOIN auth_user u ON u.id = a.manager_id
         WHERE a.correlation_key = $1`,
        [retryKey],
      )
    ).rows[0];
    expect(audit.username).toBe("manager-110807");
    expect(audit.target_type).toBe("outbox_work");
    expect(audit.target_id).toBe(String(workId));
    expect(audit.operation).toBe("retry_notification");
    expect(audit.correlation_key).toBe(retryKey);
    expect(audit.reason).not.toContain("customer@example.com");
    expect(audit.reason).not.toContain("secret-value");
    expect(audit.before).toMatchObject({
      status: "exhausted",
      effect_key: effectKey,
    });
    expect(audit.after).toMatchObject({
      status: "pending",
      effect_key: effectKey,
    });
    expect(audit.before).not.toHaveProperty("text");
    expect(audit.after).not.toHaveProperty("text");
    const serialized = JSON.stringify({
      before: audit.before,
      after: audit.after,
    });
    expect(serialized).not.toContain(noticeText);
    expect(await snapshot()).toEqual(before);
    const afterRetry = (
      await client.query(
        `SELECT id::int AS id, status, effect_key, payload, next_retry_at
         FROM outbox_outboxwork WHERE effect_key = $1`,
        [effectKey],
      )
    ).rows;
    expect(afterRetry).toHaveLength(1);
    expect(afterRetry[0]).toMatchObject({
      id: workId,
      status: "pending",
      effect_key: effectKey,
      payload: { text: noticeText },
    });

    await control("PUT", "/__control/clock", {
      now: new Date(afterRetry[0].next_retry_at).toISOString(),
    });
    await control("PUT", "/__control/telegram", { mode: "success" });
    const recovered = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(recovered.code, recovered.stderr).toBe(0);
    const telegram = await control("GET", "/__control");
    expect(telegram.messages).toEqual([
      { chatId: customerId, text: noticeText },
    ]);
    const completed = (
      await client.query(
        `SELECT status, attempt_count, outcome
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(completed.status).toBe("completed");
    expect(completed.attempt_count).toBe(4);
    expect(completed.outcome.state).toBe("succeeded");
    const attempts = await client.query(
      `SELECT outcome FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(attempts.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "failed",
      "failed",
      "succeeded",
    ]);
    expect(await snapshot()).toEqual(before);
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await control("PUT", "/__control/telegram", { mode: "success" }).catch(
      () => {},
    );
    if (workId !== undefined) {
      await client
        .query("DELETE FROM outbox_notificationattempt WHERE work_id = $1", [
          workId,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM outbox_outboxwork WHERE id = $1", [workId])
        .catch(() => {});
    }
    if (orderId !== undefined) {
      await client
        .query(
          "DELETE FROM payments_paymentreceipt WHERE customer_id = (SELECT id FROM access_customer WHERE telegram_id = $1)",
          [customerId],
        )
        .catch(() => {});
      await client
        .query(
          "DELETE FROM payments_paymentattempt WHERE customer_id = (SELECT id FROM access_customer WHERE telegram_id = $1)",
          [customerId],
        )
        .catch(() => {});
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
        .query("DELETE FROM orders_deliverysend WHERE order_id = $1", [
          orderId,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_filereference WHERE order_id = $1", [
          orderId,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)",
        [["ready-110807", retryKey]],
      )
      .catch(() => {});
    await client.end();
  }
}, 60_000);
