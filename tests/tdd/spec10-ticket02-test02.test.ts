import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision checkout refuses free settled foreign and tampered requests while resuming or sharing the active attempt guard", async () => {
  const state = readHarnessState();
  const ownerSender = "101202";
  const foreignSender = "101203";
  const submittedAt = "2026-10-01T12:00:00Z";
  const recentSendAt = "2026-09-20T08:30:00Z";
  const lateSendAt = "2026-08-01T08:30:00Z";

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
    await control("PUT", {
      memberships: {
        [ownerSender]: { status: "member" },
        [foreignSender]: { status: "member" },
      },
    });
    await control("PUT", { now: submittedAt });
    for (const sender of [ownerSender, foreignSender]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const customerIdFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const ownerId = await customerIdFor(ownerSender);
    const foreignId = await customerIdFor(foreignSender);

    const seedOrder = async (
      customerId: number,
      reference: string,
      sentAt: string,
    ) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      const orderId = order.rows[0].id as number;
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', 400, 4)
         RETURNING id::int AS id`,
        [orderId],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 200, 'paid'),
                ($1, 'final_payment', 200, 'paid')`,
        [quote.rows[0].id],
      );
      const archive = await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2)
         RETURNING id::int AS id`,
        [orderId, `archive-${reference}`],
      );
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id,
            message_id, sent_at)
         VALUES ($1, $2, 2, $3, 602, $4)`,
        [orderId, archive.rows[0].id, customerId === ownerId ? Number(ownerSender) : Number(foreignSender), sentAt],
      );
      return orderId;
    };

    const freeOrderId = await seedOrder(
      ownerId,
      "revision-guard-free-vitest",
      recentSendAt,
    );
    const freeSubmitted = await sendUpdate(
      ownerSender,
      {
        kind: "callback",
        text: "revision:submit:revision-guard-free-vitest",
        revision_text: "اصلاحیه رایگان",
      },
      "spec10-02-vitest-free",
    );
    expect(freeSubmitted.status).toBe(200);
    expect(freeSubmitted.body.fee).toBe(0);
    const freeRevision = await client.query(
      `SELECT reference FROM revisions_revision WHERE order_id = $1`,
      [freeOrderId],
    );
    const freeReference = freeRevision.rows[0].reference as string;
    const history = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(
      (history.body.buttons ?? []).some((button: { action: string }) =>
        button.action.startsWith("pay:revision_fee:"),
      ),
    ).toBe(false);
    const freeCheckout = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${freeReference}`,
    });
    expect(freeCheckout.status).toBe(409);
    expect(freeCheckout.body).toMatchObject({
      reason: "revision_fee_not_required",
    });

    const settledOrderId = await seedOrder(
      ownerId,
      "revision-guard-settled-vitest",
      recentSendAt,
    );
    await client.query(
      `INSERT INTO revisions_revision
         (order_id, reference, fee, status, eligibility, fee_settled_at)
       VALUES ($1, $2, 100, 'awaiting_confirmation', 'paid', $3)`,
      [settledOrderId, "revision-guard-settled-ref-vitest", submittedAt],
    );
    const settledCheckout = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:revision_fee:revision-guard-settled-ref-vitest",
    });
    expect(settledCheckout.status).toBe(409);
    expect(settledCheckout.body).toMatchObject({
      reason: "revision_fee_already_paid",
    });

    const foreignOrderId = await seedOrder(
      foreignId,
      "revision-guard-foreign-vitest",
      recentSendAt,
    );
    await client.query(
      `INSERT INTO revisions_revision
         (order_id, reference, fee, status, eligibility)
       VALUES ($1, $2, 350, 'awaiting_fee', 'paid')`,
      [foreignOrderId, "revision-guard-foreign-ref-vitest"],
    );
    const foreignCheckout = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:revision_fee:revision-guard-foreign-ref-vitest",
    });
    expect(foreignCheckout.status).toBe(404);
    expect(foreignCheckout.body).toMatchObject({
      reason: "revision_not_found",
    });
    expect(JSON.stringify(foreignCheckout.body)).not.toContain(
      "revision-guard-foreign-ref-vitest",
    );

    const payableOrderId = await seedOrder(
      ownerId,
      "revision-guard-payable-vitest",
      lateSendAt,
    );
    const payableSubmitted = await sendUpdate(
      ownerSender,
      {
        kind: "callback",
        text: "revision:submit:revision-guard-payable-vitest",
        revision_text: "اصلاحیه پرداختی",
      },
      "spec10-02-vitest-payable",
    );
    expect(payableSubmitted.status).toBe(200);
    expect(payableSubmitted.body.fee).toBe(350);
    const payableReference = payableSubmitted.body.reference as string;

    const tamperedBody = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableReference}`,
      amount: 349,
    });
    expect(tamperedBody.status).toBe(400);
    expect(tamperedBody.body).toMatchObject({ reason: "amount_mismatch" });
    const tamperedAction = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableReference}:349`,
    });
    expect(tamperedAction.status).toBe(400);
    expect(tamperedAction.body).toMatchObject({ reason: "amount_mismatch" });
    const attemptsBefore = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE customer_id = $1 AND revision_id = (
         SELECT id FROM revisions_revision WHERE reference = $2
       )`,
      [ownerId, payableReference],
    );
    expect(attemptsBefore.rows[0].count).toBe(0);

    const started = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableReference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const retried = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableReference}`,
    });
    expect(retried.status).toBe(200);
    expect(retried.body.attempt.reference).toBe(attemptReference);
    expect(retried.body.invoice.payload).toBe(payload);

    const competing = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(competing.status).toBe(409);
    expect(competing.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: {
        reference: attemptReference,
        purpose: "revision_fee",
      },
    });
    const cancelled = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:cancel:${attemptReference}`,
    });
    expect(cancelled.status).toBe(200);
    const topUp = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(topUp.status).toBe(200);
    const topUpReference = topUp.body.attempt.reference as string;
    const blocked = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableReference}`,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: {
        reference: topUpReference,
        purpose: "top_up",
      },
    });
    await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:cancel:${topUpReference}`,
    });

    const freeEntitlementOrderId = await seedOrder(
      ownerId,
      "revision-guard-free-entitlement-vitest",
      recentSendAt,
    );
    await client.query(
      `INSERT INTO revisions_revision
         (order_id, reference, fee, status, eligibility)
       VALUES ($1, $2, 350, 'awaiting_fee', 'free')`,
      [freeEntitlementOrderId, "revision-guard-free-entitlement-ref-vitest"],
    );
    const freeEntitlementCheckout = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:revision_fee:revision-guard-free-entitlement-ref-vitest",
    });
    expect(freeEntitlementCheckout.status).toBe(409);
    expect(freeEntitlementCheckout.body).toMatchObject({
      reason: "revision_fee_not_required",
    });
    const freeEntitlementAttempts = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE revision_id = (
         SELECT id FROM revisions_revision
         WHERE reference = 'revision-guard-free-entitlement-ref-vitest'
       )`,
    );
    expect(freeEntitlementAttempts.rows[0].count).toBe(0);
  } finally {
    await client.end();
  }
}, 60_000);
