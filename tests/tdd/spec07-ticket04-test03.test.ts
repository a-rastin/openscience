import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing and replaying both Final Payment modes keeps one reward per Order and rolls back a failed reward write", async () => {
  const state = readHarnessState();
  const inviterId = "974602";
  const invitedId = "974601";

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
    await control("PUT", {
      memberships: {
        [inviterId]: { status: "member" },
        [invitedId]: { status: "member" },
      },
    });
    for (const sender of [inviterId, invitedId]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const idFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const inviterCustomerId = await idFor(inviterId);
    const invitedCustomerId = await idFor(invitedId);

    const invitations = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:invitations",
    });
    expect(invitations.status).toBe(200);
    const token = new URL(
      invitations.body.link as string,
    ).searchParams.get("start") as string;
    expect(
      (
        await sendUpdate(invitedId, {
          kind: "message",
          text: `/start ${token}`,
        })
      ).status,
    ).toBe(200);

    const addCredit = async (amount: number, suffix: string) => {
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, $3, '[]'::jsonb, '2026-12-01T09:00:00Z')
         RETURNING id::int AS id`,
        [invitedCustomerId, `discount:${suffix}`, amount],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, '2026-12-01T09:00:00Z')`,
        [invitedCustomerId, grant.rows[0].id, amount],
      );
    };

    const seedReadyOrder = async (reference: string, suffix: string) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal',
                 'ready_for_final_payment', TRUE)
         RETURNING id::int AS id`,
        [invitedCustomerId, reference],
      );
      const orderId = order.rows[0].id as number;
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3)
         RETURNING id::int AS id`,
        [orderId],
      );
      const obligations = await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 425, 'paid'),
                ($1, 'final_payment', 425, 'unpaid')
         RETURNING id::int AS id, kind`,
        [quote.rows[0].id],
      );
      const finalObligationId = obligations.rows.find(
        (row) => row.kind === "final_payment",
      ).id as number;
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum, size)
         VALUES ($1, $2, 'archive', TRUE, $3, 'checksum', 100)`,
        [orderId, `archive-${suffix}`, `/private/archive-${suffix}`],
      );
      return { orderId, finalObligationId };
    };

    const raceSettle = async (
      sender: string,
      body: Record<string, unknown>,
      runs: Array<[number, string]>,
    ) => {
      const initial = await Promise.all(
        runs.map(([updateId, retryKey]) =>
          sendUpdate(sender, body, updateId, retryKey),
        ),
      );
      for (const [index, first] of initial.entries()) {
        let response = first;
        for (let attempt = 0; attempt < 5 && response.status === 202; attempt++) {
          response = await sendUpdate(
            sender,
            body,
            runs[index][0],
            runs[index][1],
          );
        }
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ view: "order_detail" });
      }
    };

    const inviterTotals = async () => {
      const result = await client.query(
        `SELECT (SELECT count(*)::int FROM referrals_reward
                 WHERE inviter_id = $1) AS rewards,
                (SELECT count(*)::int FROM wallet_walletgrant
                 WHERE customer_id = $1) AS grants,
                (SELECT coalesce(sum(amount), 0)::int
                 FROM wallet_walletledgerentry
                 WHERE customer_id = $1) AS available`,
        [inviterCustomerId],
      );
      return result.rows[0] as {
        rewards: number;
        grants: number;
        available: number;
      };
    };
    const orderEffects = async (reference: string) => {
      const result = await client.query(
        `SELECT ord.state AS order_state,
                ob.status AS obligation_status,
                (SELECT count(*)::int FROM payments_paymentattempt att
                 JOIN payments_paymentobligation aob ON aob.id = att.obligation_id
                 JOIN quotes_quote aq ON aq.id = aob.quote_id
                 JOIN orders_order ao ON ao.id = aq.order_id
                 WHERE ao.reference = $1) AS attempts,
                (SELECT count(*)::int FROM payments_paymentattempt att
                 JOIN payments_paymentobligation aob ON aob.id = att.obligation_id
                 JOIN quotes_quote aq ON aq.id = aob.quote_id
                 JOIN orders_order ao ON ao.id = aq.order_id
                 WHERE ao.reference = $1 AND att.status = 'settled') AS settled_attempts,
                (SELECT count(*)::int FROM payments_paymentreceipt rec
                 JOIN payments_paymentattempt att ON att.id = rec.attempt_id
                 JOIN payments_paymentobligation aob ON aob.id = att.obligation_id
                 JOIN quotes_quote aq ON aq.id = aob.quote_id
                 JOIN orders_order ao ON ao.id = aq.order_id
                 WHERE ao.reference = $1) AS receipts,
                (SELECT count(*)::int FROM referrals_reward r
                 JOIN orders_order ro ON ro.id = r.order_id
                 WHERE ro.reference = $1) AS rewards,
                (SELECT count(*)::int FROM outbox_outboxwork w
                 WHERE w.payload->>'order_reference' = $1) AS releases,
                (SELECT count(*)::int FROM wallet_walletallocation al
                 JOIN payments_paymentattempt att
                   ON att.reference = al.attempt_reference
                 JOIN payments_paymentobligation aob ON aob.id = att.obligation_id
                 JOIN quotes_quote aq ON aq.id = aob.quote_id
                 JOIN orders_order ao ON ao.id = aq.order_id
                 WHERE ao.reference = $1) AS allocations
         FROM orders_order ord
         JOIN quotes_quote q ON q.order_id = ord.id
         JOIN payments_paymentobligation ob
           ON ob.quote_id = q.id AND ob.kind = 'final_payment'
         WHERE ord.reference = $1`,
        [reference],
      );
      return result.rows[0];
    };

    const creditRef = "opaque-order-974601-credit";
    await seedReadyOrder(creditRef, "974601-credit");
    await addCredit(425, "CREDIT-974601-credit");
    await raceSettle(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${creditRef}` },
      [
        [9746011, "race-credit-a"],
        [9746012, "race-credit-b"],
      ],
    );
    expect(await inviterTotals()).toEqual({
      rewards: 1,
      grants: 1,
      available: 100,
    });
    expect(await orderEffects(creditRef)).toEqual({
      order_state: "paid_awaiting_delivery",
      obligation_status: "paid",
      attempts: 1,
      settled_attempts: 1,
      receipts: 0,
      rewards: 1,
      releases: 1,
      allocations: 1,
    });
    const creditReplay = await sendUpdate(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${creditRef}` },
      9746013,
      "replay-credit-c",
    );
    expect(creditReplay.status).toBe(200);
    expect(creditReplay.body).toMatchObject({ view: "order_detail" });
    expect(await inviterTotals()).toEqual({
      rewards: 1,
      grants: 1,
      available: 100,
    });
    expect(await orderEffects(creditRef)).toMatchObject({
      attempts: 1,
      settled_attempts: 1,
      rewards: 1,
      releases: 1,
    });

    const externalRef = "opaque-order-974601-external";
    await seedReadyOrder(externalRef, "974601-external");
    await addCredit(100, "CREDIT-974601-external");
    const started = await sendUpdate(invitedId, {
      kind: "callback",
      text: `pay:final_payment:${externalRef}`,
    });
    expect(started.status).toBe(200);
    expect(started.body.funding).toEqual({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });
    const externalPayload = started.body.invoice.payload as string;
    const approved = await sendUpdate(invitedId, {
      kind: "pre_checkout_query",
      id: "pre-974601-external",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: externalPayload,
    });
    expect(approved.body).toEqual({ ok: true });
    const externalEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: externalPayload,
      telegram_payment_charge_id: "charge-974601-external",
      provider_payment_charge_id: "provider-974601-external",
    };
    await raceSettle(invitedId, externalEvidence, [
      [9746014, "race-external-a"],
      [9746015, "race-external-b"],
    ]);
    expect(await inviterTotals()).toEqual({
      rewards: 2,
      grants: 2,
      available: 200,
    });
    expect(await orderEffects(externalRef)).toEqual({
      order_state: "paid_awaiting_delivery",
      obligation_status: "paid",
      attempts: 1,
      settled_attempts: 1,
      receipts: 1,
      rewards: 1,
      releases: 1,
      allocations: 1,
    });
    const externalReplay = await sendUpdate(
      invitedId,
      externalEvidence,
      9746016,
      "replay-external-c",
    );
    expect(externalReplay.status).toBe(200);
    expect(externalReplay.body).toMatchObject({ view: "order_detail" });
    expect(await inviterTotals()).toEqual({
      rewards: 2,
      grants: 2,
      available: 200,
    });
    expect(await orderEffects(externalRef)).toMatchObject({
      attempts: 1,
      settled_attempts: 1,
      receipts: 1,
      rewards: 1,
      releases: 1,
    });
    const distinctGrants = await client.query(
      `SELECT count(*)::int AS count,
              count(DISTINCT grant_id)::int AS grants
       FROM referrals_reward WHERE inviter_id = $1`,
      [inviterCustomerId],
    );
    expect(distinctGrants.rows).toEqual([{ count: 2, grants: 2 }]);

    const failRef = "opaque-order-974601-fail";
    const failOrder = await seedReadyOrder(failRef, "974601-fail");
    await addCredit(425, "CREDIT-974601-fail");
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_reward_974602()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.order_id = ${failOrder.orderId} THEN
           RAISE EXCEPTION 'injected reward failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER fail_reward_974602
       BEFORE INSERT ON referrals_reward
       FOR EACH ROW EXECUTE FUNCTION fail_reward_974602()`,
    );
    const failed = await sendUpdate(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${failRef}` },
      9746017,
      "retry-fail-a",
    );
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ reason: "temporary_failure" });
    expect(await inviterTotals()).toEqual({
      rewards: 2,
      grants: 2,
      available: 200,
    });
    expect(await orderEffects(failRef)).toEqual({
      order_state: "ready_for_final_payment",
      obligation_status: "unpaid",
      attempts: 0,
      settled_attempts: 0,
      receipts: 0,
      rewards: 0,
      releases: 0,
      allocations: 0,
    });

    await client.query("DROP TRIGGER fail_reward_974602 ON referrals_reward");
    await client.query("DROP FUNCTION fail_reward_974602()");
    const retried = await sendUpdate(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${failRef}` },
      9746017,
      "retry-fail-a",
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ view: "order_detail" });
    expect(await inviterTotals()).toEqual({
      rewards: 3,
      grants: 3,
      available: 300,
    });
    expect(await orderEffects(failRef)).toEqual({
      order_state: "paid_awaiting_delivery",
      obligation_status: "paid",
      attempts: 1,
      settled_attempts: 1,
      receipts: 0,
      rewards: 1,
      releases: 1,
      allocations: 1,
    });

    const failReplay = await sendUpdate(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${failRef}` },
      9746018,
      "replay-fail-b",
    );
    expect(failReplay.status).toBe(200);
    expect(failReplay.body).toMatchObject({ view: "order_detail" });
    expect(await inviterTotals()).toEqual({
      rewards: 3,
      grants: 3,
      available: 300,
    });
    expect(await orderEffects(failRef)).toEqual({
      order_state: "paid_awaiting_delivery",
      obligation_status: "paid",
      attempts: 1,
      settled_attempts: 1,
      receipts: 0,
      rewards: 1,
      releases: 1,
      allocations: 1,
    });
    const statistics = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(statistics.status).toBe(200);
    expect(statistics.body).toMatchObject({
      invited_customer_count: 1,
      rewards: 300,
    });
  } finally {
    await client.query(
      "DROP TRIGGER IF EXISTS fail_reward_974602 ON referrals_reward",
    );
    await client.query("DROP FUNCTION IF EXISTS fail_reward_974602()");
    await client.end();
  }
}, 60_000);
