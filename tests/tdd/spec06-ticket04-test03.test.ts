import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Top-up approval leaves the balance unchanged and verified success records one receipt and unrestricted grant atomically", async () => {
  const state = readHarnessState();
  const senderId = "964301";
  const rollbackSender = "964302";
  const persian = /[\u0600-\u06FF]/;

  const control = async (
    path: string,
    method: string,
    body?: unknown,
  ) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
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

  const startApprovedTopUp = async (
    sender: string,
    updateId: number,
    suffix: string,
  ) => {
    const started = await sendUpdate(sender, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      sender,
      {
        kind: "pre_checkout_query",
        id: `pre-${suffix}`,
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
      },
      updateId,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });
    return { attemptReference, payload };
  };

  try {
    await control("/__control", "PUT", {
      memberships: {
        [senderId]: { status: "member" },
        [rollbackSender]: { status: "member" },
      },
    });
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    await sendUpdate(rollbackSender, { kind: "message", text: "/start" });
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const rollbackCustomer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [rollbackSender],
    );
    const rollbackCustomerId = rollbackCustomer.rows[0].id as number;

    const originalGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 40, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:EXISTING40-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 40, $3)`,
      [customerId, originalGrant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const main = await startApprovedTopUp(senderId, 9643011, "964301");
    const afterApproval = await client.query(
      `SELECT att.status, att.approved_at IS NOT NULL AS approved,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $2) AS grant_count,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $3) AS receipt_count
       FROM payments_paymentattempt att WHERE att.reference = $1`,
      [main.attemptReference, customerId, customerId],
    );
    expect(afterApproval.rows).toEqual([
      { status: "active", approved: true, grant_count: 1, receipt_count: 0 },
    ]);
    const walletAfterApproval = await sendUpdate(senderId, {
      kind: "message",
      text: "/wallet",
    });
    expect(walletAfterApproval.status).toBe(200);
    expect(walletAfterApproval.body.balance).toEqual({
      available: 40,
      allocated: 0,
    });
    const ledgerAfterApproval = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledgerAfterApproval.rows.map((row) => row.amount)).toEqual([40]);

    await control("/__control", "PUT", {
      memberships: {
        [senderId]: { status: "left" },
        [rollbackSender]: { status: "member" },
      },
    });
    const successEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 100,
      invoice_payload: main.payload,
      telegram_payment_charge_id: "charge-964301",
      provider_payment_charge_id: "provider-964301",
    };
    const settled = await sendUpdate(
      senderId,
      successEvidence,
      9643012,
      "retry-964301-a",
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "wallet",
      balance: { available: 140, allocated: 0 },
    });
    expect(settled.body.message).toMatch(persian);

    const receipt = await client.query(
      `SELECT id::int AS id, customer_id::int AS customer_id, attempt_id::int AS attempt_id,
              obligation_id, purpose, currency, amount, credit_applied,
              invoice_payload, telegram_payment_charge_id,
              provider_payment_charge_id, evidence
       FROM payments_paymentreceipt
       WHERE telegram_payment_charge_id = $1`,
      ["charge-964301"],
    );
    expect(receipt.rows).toHaveLength(1);
    const receiptId = receipt.rows[0].id as number;
    expect(receipt.rows[0]).toMatchObject({
      customer_id: customerId,
      obligation_id: null,
      purpose: "top_up",
      currency: "XTR",
      amount: 100,
      credit_applied: 0,
      invoice_payload: main.payload,
      telegram_payment_charge_id: "charge-964301",
      provider_payment_charge_id: "provider-964301",
    });
    expect(receipt.rows[0].evidence).toMatchObject(successEvidence);
    const attemptRow = await client.query(
      `SELECT id::int AS id, status, obligation_id
       FROM payments_paymentattempt WHERE reference = $1`,
      [main.attemptReference],
    );
    expect(attemptRow.rows[0]).toEqual({
      id: receipt.rows[0].attempt_id,
      status: "settled",
      obligation_id: null,
    });

    const grants = await client.query(
      `SELECT id::int AS id, amount, offering_scope, source_reference
       FROM wallet_walletgrant WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(grants.rows).toHaveLength(2);
    expect(grants.rows[1]).toEqual({
      id: expect.any(Number),
      amount: 100,
      offering_scope: [],
      source_reference: `top-up-receipt:${receiptId}`,
    });
    const ledger = await client.query(
      `SELECT amount, grant_id::int AS grant_id
       FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows).toEqual([
      { amount: 40, grant_id: originalGrant.rows[0].id },
      { amount: 100, grant_id: grants.rows[1].id },
    ]);
    const reservations = await client.query(
      `SELECT count(*)::int AS count FROM wallet_walletreservation
       WHERE attempt_reference = $1`,
      [main.attemptReference],
    );
    expect(reservations.rows).toEqual([{ count: 0 }]);

    await control("/__control/restart-server", "POST");
    const replay = await sendUpdate(
      senderId,
      successEvidence,
      9643013,
      "retry-964301-b",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({
      view: "wallet",
      balance: { available: 140, allocated: 0 },
    });
    const replayCounts = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $1) AS receipt_count,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $2) AS grant_count,
              (SELECT count(*)::int FROM wallet_walletledgerentry
               WHERE customer_id = $3) AS ledger_count`,
      [customerId, customerId, customerId],
    );
    expect(replayCounts.rows).toEqual([
      { receipt_count: 1, grant_count: 2, ledger_count: 2 },
    ]);

    const rollback = await startApprovedTopUp(
      rollbackSender,
      9643021,
      "964302",
    );
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_topup_grant_964302()
       RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'injected grant failure';
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER fail_topup_grant_964302
       BEFORE INSERT ON wallet_walletgrant
       FOR EACH ROW EXECUTE FUNCTION fail_topup_grant_964302()`,
    );
    const rollbackEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 100,
      invoice_payload: rollback.payload,
      telegram_payment_charge_id: "charge-964302",
      provider_payment_charge_id: "provider-964302",
    };
    const failed = await sendUpdate(
      rollbackSender,
      rollbackEvidence,
      9643022,
      "retry-964302",
    );
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ reason: "temporary_failure" });
    const rollbackState = await client.query(
      `SELECT att.status,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $2) AS receipt_count,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $3) AS grant_count,
              (SELECT count(*)::int FROM wallet_walletledgerentry
               WHERE customer_id = $4) AS ledger_count
       FROM payments_paymentattempt att WHERE att.reference = $1`,
      [
        rollback.attemptReference,
        rollbackCustomerId,
        rollbackCustomerId,
        rollbackCustomerId,
      ],
    );
    expect(rollbackState.rows).toEqual([
      { status: "active", receipt_count: 0, grant_count: 0, ledger_count: 0 },
    ]);
    await client.query(
      "DROP TRIGGER fail_topup_grant_964302 ON wallet_walletgrant",
    );
    await client.query("DROP FUNCTION fail_topup_grant_964302()");
    const retried = await sendUpdate(
      rollbackSender,
      rollbackEvidence,
      9643022,
      "retry-964302",
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });
    const rollbackAfter = await client.query(
      `SELECT att.status,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $2) AS receipt_count,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $3) AS grant_count,
              (SELECT count(*)::int FROM wallet_walletledgerentry
               WHERE customer_id = $4) AS ledger_count
       FROM payments_paymentattempt att WHERE att.reference = $1`,
      [
        rollback.attemptReference,
        rollbackCustomerId,
        rollbackCustomerId,
        rollbackCustomerId,
      ],
    );
    expect(rollbackAfter.rows).toEqual([
      { status: "settled", receipt_count: 1, grant_count: 1, ledger_count: 1 },
    ]);
  } finally {
    await client.query(
      "DROP TRIGGER IF EXISTS fail_topup_grant_964302 ON wallet_walletgrant",
    );
    await client.query(
      "DROP FUNCTION IF EXISTS fail_topup_grant_964302()",
    );
    await client.end();
  }
}, 45_000);
