import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const FEES: Record<string, number> = {
  thesis_proposal: 100,
  research_proposal: 100,
  proposal_editing: 100,
  thesis: 350,
  thesis_editing: 350,
  paper: 350,
};

test("Late and timely additional Revision requests require the offering fee through checkout with zero applied credit", async () => {
  const state = readHarnessState();
  const sender = "101201";
  const persian = /[\u0600-\u06FF]/;
  const firstSendAt = "2026-08-01T08:30:00Z";
  const recentSendAt = "2026-09-20T08:30:00Z";
  const submittedAt = "2026-10-01T12:00:00Z";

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
    target: string,
    body: Record<string, unknown>,
    options: { retryKey?: string } = {},
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": target,
        ...(options.retryKey === undefined
          ? {}
          : { "Idempotency-Key": options.retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${target}`,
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
    await control("PUT", { memberships: { [sender]: { status: "member" } } });
    await control("PUT", { now: submittedAt });
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;

    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 900, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:REVISION-OFFERINGS-${sender}`, submittedAt],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 900, $3)`,
      [customerId, grant.rows[0].id, submittedAt],
    );

    const seedOrder = async (
      reference: string,
      offering: string,
      sentAt: string,
    ) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', $3, 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, reference, offering],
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
         VALUES ($1, $2, 2, $3, 601, $4)`,
        [orderId, archive.rows[0].id, Number(sender), sentAt],
      );
      return orderId;
    };

    const expectCheckout = async (
      orderId: number,
      orderReference: string,
      revisionReference: string,
      fee: number,
    ) => {
      const started = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:revision_fee:${revisionReference}`,
      });
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({
        view: "checkout",
        purpose: "revision_fee",
        revision: {
          reference: revisionReference,
          order_reference: orderReference,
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
          amount_due: fee,
          credit_applied: 0,
          external_amount: fee,
          currency: "XTR",
          revision_reference: revisionReference,
        },
        invoice: { currency: "XTR", amount: fee },
      });
      const message = String(started.body.message);
      expect(message).toMatch(persian);
      expect(message).toContain(String(fee));
      expect(message).toContain("0");
      expect(message).toContain("استار");
      expect(message).toMatch(/اصلاحیه/);
      expect(message).toMatch(/اعتبار/);
      expect(message).toMatch(/قابل پرداخت/);
      const attemptReference = started.body.attempt.reference as string;
      const attempt = await client.query(
        `SELECT purpose, status, obligation_id, revision_id::int AS revision_id,
                amount_due, credit_applied, external_amount, currency
         FROM payments_paymentattempt WHERE reference = $1`,
        [attemptReference],
      );
      expect(attempt.rows).toEqual([
        {
          purpose: "revision_fee",
          status: "active",
          obligation_id: null,
          revision_id: expect.any(Number),
          amount_due: fee,
          credit_applied: 0,
          external_amount: fee,
          currency: "XTR",
        },
      ]);
      const state = await client.query(
        `SELECT
           (SELECT count(*)::int FROM wallet_walletreservation
            WHERE attempt_reference = $1) AS reservations,
           (SELECT count(*)::int FROM wallet_walletallocation
            WHERE attempt_reference = $1) AS allocations,
           (SELECT coalesce(sum(amount), 0)::int FROM wallet_walletledgerentry
            WHERE customer_id = $2) AS ledger_total,
           (SELECT status FROM revisions_revision
            WHERE reference = $3) AS revision_status
         FROM orders_order WHERE id = $4`,
        [attemptReference, customerId, revisionReference, orderId],
      );
      expect(state.rows).toEqual([
        {
          reservations: 0,
          allocations: 0,
          ledger_total: 900,
          revision_status: "awaiting_fee",
        },
      ]);
      const cancelled = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:cancel:${attemptReference}`,
      });
      expect(cancelled.status).toBe(200);
    };

    for (const [offering, fee] of Object.entries(FEES)) {
      const lateReference = `order-${offering}-late-${sender}`;
      const lateOrderId = await seedOrder(lateReference, offering, firstSendAt);
      const lateSubmitted = await sendUpdate(
        sender,
        {
          kind: "callback",
          text: `revision:submit:${lateReference}`,
          revision_text: "متن اصلاحیه",
        },
        { retryKey: `spec10-02-late-${offering}` },
      );
      expect(lateSubmitted.status).toBe(200);
      expect(lateSubmitted.body).toMatchObject({
        eligibility: "paid",
        fee,
        status: "awaiting_fee",
        next_action: expect.stringMatching(/^pay:revision_fee:/),
      });
      const lateRevisionReferences = await client.query(
        `SELECT reference FROM revisions_revision WHERE order_id = $1`,
        [lateOrderId],
      );
      expect(lateRevisionReferences.rows).toHaveLength(1);
      const lateReferenceRow = lateRevisionReferences.rows[0].reference as string;
      expect(lateSubmitted.body.reference).toBe(lateReferenceRow);

      const history = await sendUpdate(sender, {
        kind: "callback",
        text: "view:order_history",
      });
      expect(history.status).toBe(200);
      expect(history.body.buttons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: `pay:revision_fee:${lateReferenceRow}`,
          }),
        ]),
      );
      await expectCheckout(
        lateOrderId,
        lateReference,
        lateReferenceRow,
        fee,
      );

      const timelyReference = `order-${offering}-additional-${sender}`;
      const timelyOrderId = await seedOrder(
        timelyReference,
        offering,
        recentSendAt,
      );
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version,
            submitted_at, created_at)
         VALUES ($1, $2, 0, 'delivered', 'free', 1, $3, $3)`,
        [timelyOrderId, `delivered-free-${offering}-${sender}`, recentSendAt],
      );
      const additional = await sendUpdate(
        sender,
        {
          kind: "callback",
          text: `revision:submit:${timelyReference}`,
          revision_text: "اصلاحیه دوم",
        },
        { retryKey: `spec10-02-additional-${offering}` },
      );
      expect(additional.status).toBe(200);
      expect(additional.body).toMatchObject({
        eligibility: "paid",
        fee,
        status: "awaiting_fee",
      });
      const additionalRevision = await client.query(
        `SELECT reference FROM revisions_revision
         WHERE order_id = $1 AND status = 'awaiting_fee'`,
        [timelyOrderId],
      );
      expect(additionalRevision.rows).toHaveLength(1);
      await expectCheckout(
        timelyOrderId,
        timelyReference,
        additionalRevision.rows[0].reference as string,
        fee,
      );
    }
  } finally {
    await client.end();
  }
}, 60_000);
