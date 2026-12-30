import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("An uncertain approved attempt stays pending across restart and blocks cancellation expiry and replacement checkout", async () => {
  const state = readHarnessState();
  const senderId = "963101";
  const displayName = "مشتری 963101";
  const reference = "opaque-order-963101";
  const replacementReference = "opaque-order-963101-replacement";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    sender: string,
    body: Record<string, unknown>,
    updateId?: number,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
        ...(updateId === undefined ? {} : { update_id: updateId }),
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;

    const seedOrder = async (orderReference: string) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state, intake_completed)
         VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
         RETURNING id::int AS id`,
        [customerId, orderReference],
      );
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3)
         RETURNING id::int AS id`,
        [order.rows[0].id],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 425, 'unpaid'),
                ($1, 'final_payment', 425, 'unpaid')`,
        [quote.rows[0].id],
      );
      return quote.rows[0].id as number;
    };

    const quoteId = await seedOrder(reference);
    await seedOrder(replacementReference);
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:UNCERTAIN100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate(senderId, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      senderId,
      {
        kind: "pre_checkout_query",
        id: "pre-963101",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9631011,
    );
    expect(approved.body).toEqual({ ok: true });

    const uncertain = await runOutbox([
      "payment-uncertain",
      "--telegram-id",
      senderId,
      "--attempt-reference",
      attemptReference,
      "--reason",
      "telegram_outcome_uncertain",
      "--evidence",
      JSON.stringify({ reference: "telegram-check-963101" }),
    ]);
    expect(uncertain.code, uncertain.stderr).toBe(0);

    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);

    const attemptState = async () =>
      (
        await client.query(
          `SELECT att.status AS attempt_status,
                  ob.status AS obligation_status,
                  ord.state AS order_state,
                  al.status AS allocation_status,
                  res.amount_due, res.stars_due
           FROM payments_paymentattempt att
           JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
           JOIN quotes_quote q ON q.id = ob.quote_id
           JOIN orders_order ord ON ord.id = q.order_id
           LEFT JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
           LEFT JOIN wallet_walletreservation res ON res.attempt_reference = att.reference
           WHERE att.reference = $1`,
          [attemptReference],
        )
      ).rows;

    expect(await attemptState()).toEqual([
      {
        attempt_status: "pending",
        obligation_status: "unpaid",
        order_state: "awaiting_deposit",
        allocation_status: "allocated",
        amount_due: 425,
        stars_due: 325,
      },
    ]);

    const cases = await client.query(
      `SELECT id::int AS id, kind, reason, status, purpose, amount::int AS amount,
              currency, invoice_payload, telegram_payment_charge_id, evidence
       FROM payments_paymentreconciliationcase
       WHERE attempt_id = (
         SELECT id FROM payments_paymentattempt WHERE reference = $1
       )`,
      [attemptReference],
    );
    expect(cases.rows).toHaveLength(1);
    const caseId = cases.rows[0].id as number;
    expect(cases.rows[0]).toMatchObject({
      kind: "attempt_uncertain",
      reason: "telegram_outcome_uncertain",
      status: "pending",
      purpose: "deposit",
      amount: 325,
      currency: "XTR",
      invoice_payload: payload,
      evidence: { reference: "telegram-check-963101" },
    });

    const managerSession = await createManagerSession("manager-963101");
    const attemptPage = await fetchAdminPage(
      state,
      `/admin/payments/paymentattempt/?q=${encodeURIComponent(senderId)}`,
      managerSession,
    );
    expect(attemptPage.status, attemptPage.html.slice(0, 500)).toBe(200);
    expect(attemptPage.html).toContain(attemptReference);
    expect(attemptPage.html.toLowerCase()).toContain("pending");
    expect(attemptPage.html).toContain("telegram_outcome_uncertain");
    expect(attemptPage.html).toContain(senderId);
    expect(attemptPage.html).toContain("deposit");
    expect(attemptPage.html).toContain("325");
    expect(attemptPage.html).toContain("425");
    expect(attemptPage.html).toContain(`case:${caseId}`);
    expect(attemptPage.html).toContain("approval:pre-963101");

    const casePage = await fetchAdminPage(
      state,
      `/admin/payments/paymentreconciliationcase/?q=${encodeURIComponent(senderId)}`,
      managerSession,
    );
    expect(casePage.status, casePage.html.slice(0, 500)).toBe(200);
    expect(casePage.html).toContain("attempt_uncertain");
    expect(casePage.html).toContain("telegram_outcome_uncertain");
    expect(casePage.html).toContain(`case:${caseId}`);
    expect(casePage.html).toContain("telegram-check-963101");

    const anonymousCasePage = await fetch(
      `${state.baseUrl}/admin/payments/paymentreconciliationcase/`,
      { redirect: "manual" },
    );
    expect(anonymousCasePage.status).toBe(302);
    expect(
      await anonymousCasePage.text(),
    ).not.toContain("telegram_outcome_uncertain");

    const cancelled = await runOutbox([
      "payment-cancel",
      "--telegram-id",
      senderId,
      "--attempt-reference",
      attemptReference,
    ]);
    expect(cancelled.code).toBe(2);
    expect(JSON.parse(cancelled.stdout)).toMatchObject({
      error: "AttemptAlreadyApproved",
    });
    const expired = await runOutbox([
      "payment-expire",
      "--telegram-id",
      senderId,
      "--attempt-reference",
      attemptReference,
    ]);
    expect(expired.code).toBe(0);
    expect(JSON.parse(expired.stdout)).toMatchObject({ status: "pending" });

    const replacement = await sendUpdate(senderId, {
      kind: "callback",
      text: `pay:deposit:${replacementReference}`,
    });
    expect(replacement.status).toBe(409);
    expect(replacement.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: { reference: attemptReference },
    });
    const sameCheckout = await sendUpdate(senderId, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(sameCheckout.status).toBe(409);
    expect(sameCheckout.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: { reference: attemptReference },
    });

    expect(await attemptState()).toEqual([
      {
        attempt_status: "pending",
        obligation_status: "unpaid",
        order_state: "awaiting_deposit",
        allocation_status: "allocated",
        amount_due: 425,
        stars_due: 325,
      },
    ]);
    const attempts = await client.query(
      "SELECT count(*)::int AS count FROM payments_paymentattempt WHERE customer_id = $1",
      [customerId],
    );
    expect(attempts.rows).toEqual([{ count: 1 }]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100]);
    const receipts = await client.query(
      "SELECT count(*)::int AS count FROM payments_paymentreceipt WHERE customer_id = $1",
      [customerId],
    );
    expect(receipts.rows).toEqual([{ count: 0 }]);
    const obligations = await client.query(
      `SELECT kind, status FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [quoteId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", status: "unpaid" },
      { kind: "final_payment", status: "unpaid" },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
