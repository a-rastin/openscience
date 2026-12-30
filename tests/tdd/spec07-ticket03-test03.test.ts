import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing both invitations against an external first Deposit settles once and keeps only the winning outcome", async () => {
  const state = readHarnessState();
  const inviterA1 = "973301";
  const inviterB1 = "973302";
  const invitedC1 = "973303";
  const inviterA2 = "973304";
  const inviterB2 = "973305";
  const invitedC2 = "973306";
  const everyone = [
    inviterA1,
    inviterB1,
    invitedC1,
    inviterA2,
    inviterB2,
    invitedC2,
  ];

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
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const connect = async () => {
    const client = new pg.Client({
      host: state.database.host,
      port: state.database.port,
      database: state.database.name,
      user: state.database.user,
      password: state.database.password,
    });
    await client.connect();
    return client;
  };
  const client = await connect();
  const blockers = [] as pg.Client[];

  const waitForUngrantedLocks = async (minimum: number) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await client.query(
        "SELECT count(*)::int AS count FROM pg_locks WHERE NOT granted",
      );
      if ((result.rows[0].count as number) >= minimum) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`timed out waiting for ${minimum} blocked locks`);
  };

  try {
    await control("PUT", {
      memberships: Object.fromEntries(
        everyone.map((sender) => [sender, { status: "member" }]),
      ),
    });
    for (const sender of everyone) {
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
    const idA1 = await idFor(inviterA1);
    const idB1 = await idFor(inviterB1);
    const idC1 = await idFor(invitedC1);
    const idA2 = await idFor(inviterA2);
    const idB2 = await idFor(inviterB2);
    const idC2 = await idFor(invitedC2);

    const tokenFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:invitations",
      });
      expect(response.status).toBe(200);
      return new URL(response.body.link as string).searchParams.get(
        "start",
      ) as string;
    };
    const tokenA1 = await tokenFor(inviterA1);
    const tokenB1 = await tokenFor(inviterB1);
    const tokenA2 = await tokenFor(inviterA2);
    const tokenB2 = await tokenFor(inviterB2);

    const seedOrder = async (
      customerId: number,
      reference: string,
      grantAmount: number,
    ) => {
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
      if (grantAmount > 0) {
        const grant = await client.query(
          `INSERT INTO wallet_walletgrant
             (customer_id, source_reference, amount, offering_scope, created_at)
           VALUES ($1, $2, $3, '[]'::jsonb, $4)
           RETURNING id::int AS id`,
          [customerId, `discount:RACE-${reference}`, grantAmount, "2026-12-01T09:00:00Z"],
        );
        await client.query(
          `INSERT INTO wallet_walletledgerentry
             (customer_id, grant_id, amount, created_at)
           VALUES ($1, $2, $3, $4)`,
          [customerId, grant.rows[0].id, grantAmount, "2026-12-01T09:00:00Z"],
        );
      }
      return {
        orderId: order.rows[0].id as number,
        depositObligationId,
      };
    };

    const prepareExternalDeposit = async (
      sender: string,
      reference: string,
      customerId: number,
    ) => {
      const seeded = await seedOrder(customerId, reference, 100);
      const started = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:deposit:${reference}`,
      });
      expect(started.status).toBe(200);
      const payload = started.body.invoice.payload as string;
      const approved = await sendUpdate(sender, {
        kind: "pre_checkout_query",
        id: `pre-${reference}`,
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      });
      expect(approved.body).toEqual({ ok: true });
      return { ...seeded, payload };
    };

    const settleExternalDeposit = (
      sender: string,
      payload: string,
      chargeId: string,
    ) =>
      sendUpdate(sender, {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: `provider-${chargeId}`,
      });

    const invitationsFor = async (customerId: number) => {
      const result = await client.query(
        `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
         FROM referrals_invitation WHERE invited_id = $1`,
        [customerId],
      );
      return result.rows;
    };
    const cutoffFor = async (customerId: number) => {
      const result = await client.query(
        "SELECT first_deposit_settled_at FROM access_customer WHERE id = $1",
        [customerId],
      );
      return result.rows[0].first_deposit_settled_at as Date | null;
    };
    const statisticsFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:statistics",
      });
      expect(response.status).toBe(200);
      return response.body as { invited_customer_count: number };
    };

    const c1 = await prepareExternalDeposit(
      invitedC1,
      "opaque-order-973303",
      idC1,
    );
    const c2 = await prepareExternalDeposit(
      invitedC2,
      "opaque-order-973306",
      idC2,
    );

    // Settlement wins: block the inviters so both invitations wait while the
    // Deposit settles and closes eligibility.
    const inviterBlocker = await connect();
    blockers.push(inviterBlocker);
    await inviterBlocker.query("BEGIN");
    await inviterBlocker.query(
      `SELECT id FROM access_customer
       WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`,
      [[idA1, idB1]],
    );
    const blockedInvitations = Promise.all([
      sendUpdate(invitedC1, {
        kind: "message",
        text: `/start ${tokenA1}`,
      }),
      sendUpdate(invitedC1, {
        kind: "message",
        text: `/start ${tokenB1}`,
      }),
    ]);
    await waitForUngrantedLocks(2);
    const settledFirst = await settleExternalDeposit(
      invitedC1,
      c1.payload,
      "charge-973303",
    );
    expect(settledFirst.status).toBe(200);
    expect(settledFirst.body).toMatchObject({ view: "order_detail" });
    await inviterBlocker.query("ROLLBACK");
    for (const result of await blockedInvitations) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }
    const replay = await settleExternalDeposit(
      invitedC1,
      c1.payload,
      "charge-973303",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ view: "order_detail" });
    expect(await invitationsFor(idC1)).toEqual([]);
    expect(await cutoffFor(idC1)).not.toBeNull();
    expect(await statisticsFor(inviterA1)).toMatchObject({
      invited_customer_count: 0,
    });
    expect(await statisticsFor(inviterB1)).toMatchObject({
      invited_customer_count: 0,
    });
    const settledOnce = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE telegram_payment_charge_id = $1) AS receipts,
              (SELECT status FROM payments_paymentobligation WHERE id = $2) AS obligation_status,
              (SELECT state FROM orders_order WHERE id = $3) AS order_state`,
      ["charge-973303", c1.depositObligationId, c1.orderId],
    );
    expect(settledOnce.rows).toEqual([
      {
        receipts: 1,
        obligation_status: "paid",
        order_state: "awaiting_review",
      },
    ]);

    // Invitation wins: pause the first attribution while it holds the invited
    // Customer lock, then let the Deposit settle after that attribution commits.
    await client.query(`
      CREATE OR REPLACE FUNCTION ticket03_block_invitation_insert()
      RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(973303001);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await client.query(
      "DROP TRIGGER IF EXISTS ticket03_block_invitation ON referrals_invitation",
    );
    await client.query(`
      CREATE TRIGGER ticket03_block_invitation
      BEFORE INSERT ON referrals_invitation
      FOR EACH ROW EXECUTE FUNCTION ticket03_block_invitation_insert()
    `);
    const advisoryBlocker = await connect();
    blockers.push(advisoryBlocker);
    await advisoryBlocker.query("BEGIN");
    await advisoryBlocker.query("SELECT pg_advisory_xact_lock(973303001)");

    const winningInvitation = sendUpdate(invitedC2, {
      kind: "message",
      text: `/start ${tokenA2}`,
    });
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline) {
      const waiting = await client.query(
        `SELECT count(*)::int AS count FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted`,
      );
      if ((waiting.rows[0].count as number) >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const losingInvitation = sendUpdate(invitedC2, {
      kind: "message",
      text: `/start ${tokenB2}`,
    });
    const racingSettlement = settleExternalDeposit(
      invitedC2,
      c2.payload,
      "charge-973306",
    );
    await waitForUngrantedLocks(3);
    await advisoryBlocker.query("ROLLBACK");

    const [winningResult, losingResult, raceSettlementResult] =
      await Promise.all([
        winningInvitation,
        losingInvitation,
        racingSettlement,
      ]);
    for (const result of [winningResult, losingResult]) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }
    expect(raceSettlementResult.status).toBe(200);
    expect(raceSettlementResult.body).toMatchObject({ view: "order_detail" });
    expect(await invitationsFor(idC2)).toEqual([
      { inviter_id: idA2, invited_id: idC2 },
    ]);
    expect(await cutoffFor(idC2)).not.toBeNull();
    expect(await statisticsFor(inviterA2)).toMatchObject({
      invited_customer_count: 1,
    });
    expect(await statisticsFor(inviterB2)).toMatchObject({
      invited_customer_count: 0,
    });
    const settledC2 = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE telegram_payment_charge_id = $1) AS receipts,
              (SELECT status FROM payments_paymentobligation WHERE id = $2) AS obligation_status,
              (SELECT state FROM orders_order WHERE id = $3) AS order_state`,
      ["charge-973306", c2.depositObligationId, c2.orderId],
    );
    expect(settledC2.rows).toEqual([
      {
        receipts: 1,
        obligation_status: "paid",
        order_state: "awaiting_review",
      },
    ]);
  } finally {
    for (const blocker of blockers) {
      await blocker.query("ROLLBACK").catch(() => {});
      await blocker.end().catch(() => {});
    }
    await client
      .query(
        "DROP TRIGGER IF EXISTS ticket03_block_invitation ON referrals_invitation",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS ticket03_block_invitation_insert()")
      .catch(() => {});
    await client.end();
  }
}, 30_000);
