import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing and replaying Final Payment settles once and reward or release failures roll back settlement", async () => {
  const state = readHarnessState();
  const raceSender = "965501";
  const raceInviter = "965502";
  const rewardFailureSender = "965503";
  const rewardFailureInviter = "965504";
  const releaseFailureSender = "965505";
  const releaseFailureInviter = "965506";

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
        [raceSender]: { status: "member" },
        [raceInviter]: { status: "member" },
        [rewardFailureSender]: { status: "member" },
        [rewardFailureInviter]: { status: "member" },
        [releaseFailureSender]: { status: "member" },
        [releaseFailureInviter]: { status: "member" },
      },
    });
    for (const sender of [
      raceSender,
      raceInviter,
      rewardFailureSender,
      rewardFailureInviter,
      releaseFailureSender,
      releaseFailureInviter,
    ]) {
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

    const seedApprovedFinalPayment = async (
      sender: string,
      inviter: string,
      reference: string,
      suffix: string,
    ) => {
      const customerId = await customerIdFor(sender);
      const inviterId = await customerIdFor(inviter);
      await client.query(
        `INSERT INTO referrals_invitation (inviter_id, invited_id, created_at)
         VALUES ($1, $2, NOW())`,
        [inviterId, customerId],
      );
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal',
                 'ready_for_final_payment', TRUE)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      const orderId = order.rows[0].id as number;
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3)
         RETURNING id::int AS id`,
        [orderId],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 425, 'paid'),
                ($1, 'final_payment', 425, 'unpaid')`,
        [quote.rows[0].id],
      );
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum, size)
         VALUES ($1, $2, 'archive', TRUE, $3, 'checksum', 100)`,
        [orderId, `archive-${suffix}`, `/private/archive-${suffix}`],
      );
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, 100, '[]'::jsonb, '2026-12-01T09:00:00Z')
         RETURNING id::int AS id`,
        [customerId, `discount:${suffix}`],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, 100, '2026-12-01T09:00:00Z')`,
        [customerId, grant.rows[0].id],
      );
      const started = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:final_payment:${reference}`,
      });
      expect(started.status).toBe(200);
      const payload = started.body.invoice.payload as string;
      const approved = await sendUpdate(
        sender,
        {
          kind: "pre_checkout_query",
          id: `pre-${suffix}`,
          currency: "XTR",
          total_amount: 325,
          invoice_payload: payload,
        },
        Number(`${suffix}1`),
      );
      expect(approved.body).toEqual({ ok: true });
      return {
        customerId,
        inviterId,
        orderId,
        reference,
        payload,
        evidence: {
          kind: "successful_payment",
          currency: "XTR",
          total_amount: 325,
          invoice_payload: payload,
          telegram_payment_charge_id: `charge-${suffix}`,
          provider_payment_charge_id: `provider-${suffix}`,
        },
      };
    };

    const countEffects = async (
      seed: { customerId: number; inviterId: number; reference: string },
    ) => {
      const result = await client.query(
        `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
                 WHERE customer_id = $1) AS receipts,
                (SELECT count(*)::int FROM payments_paymentattempt
                 WHERE customer_id = $1 AND status = 'settled') AS settled_attempts,
                (SELECT count(*)::int FROM payments_paymentobligation ob
                 JOIN quotes_quote q ON q.id = ob.quote_id
                 JOIN orders_order ord ON ord.id = q.order_id
                 WHERE ord.reference = $2
                   AND ob.kind = 'final_payment' AND ob.status = 'paid') AS paid_obligations,
                (SELECT state FROM orders_order WHERE reference = $2) AS order_state,
                (SELECT count(*)::int FROM referrals_reward
                 WHERE inviter_id = $3) AS rewards,
                (SELECT count(*)::int FROM wallet_walletgrant
                 WHERE customer_id = $3) AS inviter_grants,
                (SELECT count(*)::int FROM outbox_outboxwork
                 WHERE payload->>'order_reference' = $2) AS releases,
                (SELECT al.status FROM wallet_walletallocation al
                 JOIN payments_paymentattempt att
                   ON att.reference = al.attempt_reference
                 WHERE att.customer_id = $1) AS allocation_status,
                (SELECT count(*)::int FROM wallet_walletledgerentry
                 WHERE customer_id = $1) AS customer_ledger_entries`,
        [seed.customerId, seed.reference, seed.inviterId],
      );
      return result.rows[0];
    };

    const race = await seedApprovedFinalPayment(
      raceSender,
      raceInviter,
      "opaque-order-965501",
      "965501",
    );
    const raceResponses = await Promise.all([
      sendUpdate(raceSender, race.evidence, 9655012, "retry-965501-a"),
      sendUpdate(raceSender, race.evidence, 9655013, "retry-965501-b"),
    ]);
    const raceIds = [
      [9655012, "retry-965501-a"],
      [9655013, "retry-965501-b"],
    ] as const;
    for (const [index, response] of raceResponses.entries()) {
      expect([200, 202]).toContain(response.status);
      const finalized =
        response.status === 202
          ? await sendUpdate(
              raceSender,
              race.evidence,
              raceIds[index][0],
              raceIds[index][1],
            )
          : response;
      expect(finalized.status).toBe(200);
      expect(finalized.body).toMatchObject({ view: "order_detail" });
    }
    expect(await countEffects(race)).toEqual({
      receipts: 1,
      settled_attempts: 1,
      paid_obligations: 1,
      order_state: "paid_awaiting_delivery",
      rewards: 1,
      inviter_grants: 1,
      releases: 1,
      allocation_status: "spent",
      customer_ledger_entries: 2,
    });
    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);
    const replay = await sendUpdate(
      raceSender,
      race.evidence,
      9655014,
      "retry-965501-c",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ view: "order_detail" });
    expect(await countEffects(race)).toEqual({
      receipts: 1,
      settled_attempts: 1,
      paid_obligations: 1,
      order_state: "paid_awaiting_delivery",
      rewards: 1,
      inviter_grants: 1,
      releases: 1,
      allocation_status: "spent",
      customer_ledger_entries: 2,
    });

    const rewardFailure = await seedApprovedFinalPayment(
      rewardFailureSender,
      rewardFailureInviter,
      "opaque-order-965503",
      "965503",
    );
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_reward_965504()
       RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'injected reward failure';
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER fail_reward_965504
       BEFORE INSERT ON referrals_reward
       FOR EACH ROW EXECUTE FUNCTION fail_reward_965504()`,
    );
    const rewardFailed = await sendUpdate(
      rewardFailureSender,
      rewardFailure.evidence,
      9655032,
      "retry-965503",
    );
    expect(rewardFailed.status).toBe(503);
    expect(rewardFailed.body).toMatchObject({ reason: "temporary_failure" });
    expect(await countEffects(rewardFailure)).toEqual({
      receipts: 0,
      settled_attempts: 0,
      paid_obligations: 0,
      order_state: "ready_for_final_payment",
      rewards: 0,
      inviter_grants: 0,
      releases: 0,
      allocation_status: "allocated",
      customer_ledger_entries: 1,
    });
    await client.query(
      "DROP TRIGGER fail_reward_965504 ON referrals_reward",
    );
    await client.query("DROP FUNCTION fail_reward_965504()");
    const rewardRetried = await sendUpdate(
      rewardFailureSender,
      rewardFailure.evidence,
      9655032,
      "retry-965503",
    );
    expect(rewardRetried.status).toBe(200);
    expect(rewardRetried.body).toMatchObject({ view: "order_detail" });
    expect(await countEffects(rewardFailure)).toEqual({
      receipts: 1,
      settled_attempts: 1,
      paid_obligations: 1,
      order_state: "paid_awaiting_delivery",
      rewards: 1,
      inviter_grants: 1,
      releases: 1,
      allocation_status: "spent",
      customer_ledger_entries: 2,
    });

    const releaseFailure = await seedApprovedFinalPayment(
      releaseFailureSender,
      releaseFailureInviter,
      "opaque-order-965505",
      "965505",
    );
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_release_965506()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.payload->>'order_reference' = 'opaque-order-965505' THEN
           RAISE EXCEPTION 'injected release failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER fail_release_965506
       BEFORE INSERT ON outbox_outboxwork
       FOR EACH ROW EXECUTE FUNCTION fail_release_965506()`,
    );
    const releaseFailed = await sendUpdate(
      releaseFailureSender,
      releaseFailure.evidence,
      9655052,
      "retry-965505",
    );
    expect(releaseFailed.status).toBe(503);
    expect(releaseFailed.body).toMatchObject({ reason: "temporary_failure" });
    expect(await countEffects(releaseFailure)).toEqual({
      receipts: 0,
      settled_attempts: 0,
      paid_obligations: 0,
      order_state: "ready_for_final_payment",
      rewards: 0,
      inviter_grants: 0,
      releases: 0,
      allocation_status: "allocated",
      customer_ledger_entries: 1,
    });
    const inviterAfterRollback = await client.query(
      `SELECT (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $1) AS grants,
              (SELECT count(*)::int FROM wallet_walletledgerentry
               WHERE customer_id = $1) AS ledger_entries`,
      [releaseFailure.inviterId],
    );
    expect(inviterAfterRollback.rows).toEqual([
      { grants: 0, ledger_entries: 0 },
    ]);
    await client.query(
      "DROP TRIGGER fail_release_965506 ON outbox_outboxwork",
    );
    await client.query("DROP FUNCTION fail_release_965506()");
    const releaseRetried = await sendUpdate(
      releaseFailureSender,
      releaseFailure.evidence,
      9655052,
      "retry-965505",
    );
    expect(releaseRetried.status).toBe(200);
    expect(releaseRetried.body).toMatchObject({ view: "order_detail" });
    expect(await countEffects(releaseFailure)).toEqual({
      receipts: 1,
      settled_attempts: 1,
      paid_obligations: 1,
      order_state: "paid_awaiting_delivery",
      rewards: 1,
      inviter_grants: 1,
      releases: 1,
      allocation_status: "spent",
      customer_ledger_entries: 2,
    });
  } finally {
    await client.query(
      "DROP TRIGGER IF EXISTS fail_reward_965504 ON referrals_reward",
    );
    await client.query("DROP FUNCTION IF EXISTS fail_reward_965504()");
    await client.query(
      "DROP TRIGGER IF EXISTS fail_release_965506 ON outbox_outboxwork",
    );
    await client.query("DROP FUNCTION IF EXISTS fail_release_965506()");
    await client.end();
  }
}, 60_000);
