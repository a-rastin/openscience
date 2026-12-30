import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision fee checkout shows 100 and 350 Stars with zero applied credit and issues XTR invoices despite Wallet balance", async () => {
  const state = readHarnessState();
  const firstSender = "966101";
  const secondSender = "966102";
  const persian = /[\u0600-\u06FF]/;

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
        [firstSender]: { status: "member" },
        [secondSender]: { status: "member" },
      },
    });
    for (const sender of [firstSender, secondSender]) {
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

    const seedPayableRevision = async (
      sender: string,
      reference: string,
      fee: number,
    ) => {
      const customerId = await customerIdFor(sender);
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'thesis_writing',
                 'delivered', TRUE)
         RETURNING id::int AS id`,
        [customerId, `order-${reference}`],
      );
      const revision = await client.query(
        `INSERT INTO revisions_revision (order_id, reference, fee, status)
         VALUES ($1, $2, $3, 'awaiting_fee')
         RETURNING id::int AS id`,
        [order.rows[0].id, reference, fee],
      );
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, 900, '[]'::jsonb, $3)
         RETURNING id::int AS id`,
        [customerId, `discount:REVISION-${sender}`, "2026-12-01T09:00:00Z"],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, 900, $3)`,
        [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
      );
      return {
        customerId,
        orderId: order.rows[0].id as number,
        revisionId: revision.rows[0].id as number,
      };
    };

    for (const [sender, reference, fee] of [
      [firstSender, "revision-fee-100", 100],
      [secondSender, "revision-fee-350", 350],
    ] as const) {
      const seeded = await seedPayableRevision(sender, reference, fee);
      const started = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:revision_fee:${reference}`,
      });
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({
        view: "checkout",
        purpose: "revision_fee",
        message: expect.stringMatching(persian),
        total: fee,
        revision: {
          reference,
          order_reference: `order-${reference}`,
          fee,
          status: "awaiting_fee",
        },
        funding: {
          amount_due: fee,
          credit_applied: 0,
          external_amount: fee,
        },
        attempt: {
          purpose: "revision_fee",
          status: "active",
          amount_due: fee,
          credit_applied: 0,
          external_amount: fee,
          currency: "XTR",
          revision_reference: reference,
        },
        invoice: {
          currency: "XTR",
          amount: fee,
        },
      });
      const message = String(started.body.message);
      expect(message).toContain(String(fee));
      expect(message).toContain("0");
      expect(message).toContain("استار");
      expect(message).toMatch(/اصلاحیه/);
      expect(message).toMatch(/اعتبار/);
      expect(message).toMatch(/قابل پرداخت/);
      const payload = started.body.invoice.payload as string;
      expect(typeof payload).toBe("string");
      expect(payload.length).toBeGreaterThan(8);
      expect(started.body.invoice.currency).toBe("XTR");

      const attemptReference = started.body.attempt.reference as string;
      const attempt = await client.query(
        `SELECT purpose, status, obligation_id, revision_id::int AS revision_id,
                amount_due, credit_applied, external_amount, currency,
                invoice_payload
         FROM payments_paymentattempt WHERE reference = $1`,
        [attemptReference],
      );
      expect(attempt.rows).toEqual([
        {
          purpose: "revision_fee",
          status: "active",
          obligation_id: null,
          revision_id: seeded.revisionId,
          amount_due: fee,
          credit_applied: 0,
          external_amount: fee,
          currency: "XTR",
          invoice_payload: payload,
        },
      ]);
      const revision = await client.query(
        `SELECT fee, status, fee_settled_at
         FROM revisions_revision WHERE id = $1`,
        [seeded.revisionId],
      );
      expect(revision.rows).toEqual([
        { fee, status: "awaiting_fee", fee_settled_at: null },
      ]);
      const wallet = await client.query(
        `SELECT
           (SELECT count(*)::int FROM wallet_walletreservation
            WHERE attempt_reference = $1) AS reservations,
           (SELECT count(*)::int FROM wallet_walletallocation
            WHERE attempt_reference = $1) AS allocations,
           (SELECT coalesce(sum(amount), 0)::int FROM wallet_walletledgerentry
            WHERE customer_id = $2) AS ledger_total`,
        [attemptReference, seeded.customerId],
      );
      expect(wallet.rows).toEqual([
        { reservations: 0, allocations: 0, ledger_total: 900 },
      ]);
    }
  } finally {
    await client.end();
  }
}, 30_000);
