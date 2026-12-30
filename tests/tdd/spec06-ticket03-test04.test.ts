import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Later verified success settles a pending attempt once resolves its matching case and leaves unresolved conflicts with no Manager manual control", async () => {
  const state = readHarnessState();
  const senderId = "963401";
  const reference = "opaque-order-963401";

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
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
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
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پروپوزال', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [order.rows[0].id],
    );
    const obligations = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')
       RETURNING id::int AS id, kind`,
      [quote.rows[0].id],
    );
    const depositObligationId = obligations.rows.find(
      (row) => row.kind === "deposit",
    ).id as number;
    const finalPaymentObligationId = obligations.rows.find(
      (row) => row.kind === "final_payment",
    ).id as number;
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:RESOLVE100-${senderId}`, "2026-12-01T09:00:00Z"],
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
        id: "pre-963401",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9634011,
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
      JSON.stringify({ reference: "telegram-check-963401" }),
    ]);
    expect(uncertain.code, uncertain.stderr).toBe(0);

    const conflictEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 999,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-963401-conflict",
    };
    const conflict = await sendUpdate(senderId, conflictEvidence, 9634012);
    expect(conflict.status).toBe(200);

    const attemptRow = await client.query(
      `SELECT id::int AS id, status FROM payments_paymentattempt
       WHERE reference = $1`,
      [attemptReference],
    );
    const attemptId = attemptRow.rows[0].id as number;
    expect(attemptRow.rows[0].status).toBe("pending");

    const managerSession = await createManagerSession("manager-963401");
    const obligationList = await fetchAdminPage(
      state,
      "/admin/payments/paymentobligation/",
      managerSession,
    );
    expect(
      obligationList.status,
      obligationList.html.slice(0, 500),
    ).toBe(200);
    const attemptPost = await postAdminForm(
      state,
      `/admin/payments/paymentattempt/${attemptId}/change/`,
      managerSession,
      obligationList,
      { status: "settled" },
    );
    expect(attemptPost.status).toBe(403);
    const obligationPost = await postAdminForm(
      state,
      `/admin/payments/paymentobligation/${finalPaymentObligationId}/change/`,
      managerSession,
      obligationList,
      { status: "paid" },
    );
    expect(obligationPost.status).toBe(403);
    const untouched = await client.query(
      `SELECT att.status AS attempt_status, ob.status AS obligation_status
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = $2
       WHERE att.id = $1`,
      [attemptId, finalPaymentObligationId],
    );
    expect(untouched.rows).toEqual([
      { attempt_status: "pending", obligation_status: "unpaid" },
    ]);

    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);

    const casesBefore = await client.query(
      `SELECT id::int AS id, kind, reason, status, resolved_at
       FROM payments_paymentreconciliationcase
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(casesBefore.rows).toHaveLength(2);
    const attemptCaseId = casesBefore.rows.find(
      (row) => row.kind === "attempt_uncertain",
    ).id as number;
    const conflictCaseId = casesBefore.rows.find(
      (row) => row.kind === "unmatched_payment",
    ).id as number;
    expect(casesBefore.rows).toEqual([
      {
        id: attemptCaseId,
        kind: "attempt_uncertain",
        reason: "telegram_outcome_uncertain",
        status: "pending",
        resolved_at: null,
      },
      {
        id: conflictCaseId,
        kind: "unmatched_payment",
        reason: "amount_mismatch",
        status: "pending",
        resolved_at: null,
      },
    ]);

    const successEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-963401-ok",
      provider_payment_charge_id: "provider-963401-ok",
    };
    const settled = await sendUpdate(
      senderId,
      successEvidence,
      9634013,
      "retry-success-963401",
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ view: "order_detail" });
    expect(String(settled.body.message)).toContain("در انتظار بررسی");

    const effects = await client.query(
      `SELECT ord.state AS order_state,
              att.status AS attempt_status,
              ob.status AS obligation_status,
              al.status AS allocation_status,
              c.first_deposit_settled_at IS NOT NULL AS cutoff_set
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       JOIN access_customer c ON c.id = ord.customer_id
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(effects.rows).toEqual([
      {
        order_state: "awaiting_review",
        attempt_status: "settled",
        obligation_status: "paid",
        allocation_status: "spent",
        cutoff_set: true,
      },
    ]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100, -100]);
    const receipts = await client.query(
      `SELECT telegram_payment_charge_id, amount, obligation_id::int AS obligation_id
       FROM payments_paymentreceipt
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(receipts.rows).toEqual([
      {
        telegram_payment_charge_id: "charge-963401-ok",
        amount: 325,
        obligation_id: depositObligationId,
      },
    ]);

    const casesAfter = await client.query(
      `SELECT id::int AS id, kind, reason, status, resolved_at
       FROM payments_paymentreconciliationcase
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    const resolvedCase = casesAfter.rows.find(
      (row) => row.id === attemptCaseId,
    );
    const unresolvedCase = casesAfter.rows.find(
      (row) => row.id === conflictCaseId,
    );
    expect(resolvedCase).toMatchObject({
      kind: "attempt_uncertain",
      reason: "telegram_outcome_uncertain",
      status: "resolved",
      resolved_at: expect.anything(),
    });
    expect(new Date(resolvedCase.resolved_at).toISOString()).toBeDefined();
    expect(unresolvedCase).toEqual({
      id: conflictCaseId,
      kind: "unmatched_payment",
      reason: "amount_mismatch",
      status: "pending",
      resolved_at: null,
    });
    const resolvedAt = resolvedCase.resolved_at as string;

    const replay = await sendUpdate(
      senderId,
      successEvidence,
      9634014,
      "retry-success-963401-b",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ view: "order_detail" });
    const casesReplay = await client.query(
      `SELECT resolved_at FROM payments_paymentreconciliationcase
       WHERE id = $1`,
      [attemptCaseId],
    );
    expect(casesReplay.rows).toEqual([{ resolved_at: resolvedAt }]);
    const counts = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $1) AS receipt_count,
              (SELECT count(*)::int FROM payments_paymentreconciliationcase
               WHERE customer_id = $2) AS case_count,
              (SELECT count(*)::int FROM payments_paymentattempt
               WHERE customer_id = $3) AS attempt_count`,
      [customerId, customerId, customerId],
    );
    expect(counts.rows).toEqual([
      { receipt_count: 1, case_count: 2, attempt_count: 1 },
    ]);
    const ledgerAfterReplay = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledgerAfterReplay.rows.map((row) => row.amount)).toEqual([
      100, -100,
    ]);

    const casePage = await fetchAdminPage(
      state,
      `/admin/payments/paymentreconciliationcase/?q=${encodeURIComponent(senderId)}`,
      managerSession,
    );
    expect(casePage.status, casePage.html.slice(0, 500)).toBe(200);
    expect(casePage.html).toContain(`case:${attemptCaseId}`);
    expect(casePage.html).toContain(`case:${conflictCaseId}`);
    expect(casePage.html.toLowerCase()).toContain("resolved");
    expect(casePage.html.toLowerCase()).toContain("pending");
    expect(casePage.html).toContain("amount_mismatch");
    expect(casePage.html).toContain("telegram_outcome_uncertain");

    const obligationAfter = await client.query(
      `SELECT kind, status FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [quote.rows[0].id],
    );
    expect(obligationAfter.rows).toEqual([
      { kind: "deposit", status: "paid" },
      { kind: "final_payment", status: "unpaid" },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
