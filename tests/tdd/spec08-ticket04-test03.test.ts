import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Declining records one pending portion per original Wallet allocation or Telegram receipt and enforces source uniqueness", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const update = async (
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
          display_name: `Customer ${sender}`,
          chat_type: "private",
          ...body,
        }),
      });
      return { status: response.status, body: await response.json() };
    };

    const sender = "981301";
    const reference = "decline-two-allocations";
    expect(
      (await update(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;
    const inserted = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'Title two allocations', 'Researcher', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id`,
      [customerId, reference],
    );
    const orderId = inserted.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3) RETURNING id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount)
       VALUES ($1, 'deposit', 425), ($1, 'final_payment', 425)`,
      [quote.rows[0].id],
    );
    const firstGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 60, '[]'::jsonb, '2026-01-01T00:00:00Z')
       RETURNING id`,
      [customerId, `discount:first-${sender}`],
    );
    const secondGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 40, '[]'::jsonb, '2026-01-02T00:00:00Z')
       RETURNING id`,
      [customerId, `discount:second-${sender}`],
    );
    for (const [grantId, amount] of [
      [firstGrant.rows[0].id, 60],
      [secondGrant.rows[0].id, 40],
    ] as const) {
      await client.query(
        `INSERT INTO wallet_walletledgerentry (customer_id, grant_id, amount)
         VALUES ($1, $2, $3)`,
        [customerId, grantId, amount],
      );
    }

    const started = await update(sender, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    expect(started.body.funding).toEqual({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });
    const payment = {
      currency: "XTR",
      total_amount: 325,
      invoice_payload: started.body.invoice.payload,
    };
    const approved = await update(sender, {
      kind: "pre_checkout_query",
      id: "pre-decline-two-allocations",
      ...payment,
    });
    expect(approved).toEqual({ status: 200, body: { ok: true } });
    const settled = await update(sender, {
      kind: "successful_payment",
      telegram_payment_charge_id: "charge-decline-two-allocations",
      ...payment,
    });
    expect(settled.status).toBe(200);

    const allocations = await client.query(
      `SELECT wa.id::int AS id, wa.amount
       FROM wallet_walletallocation wa
       JOIN payments_paymentattempt pa ON pa.reference = wa.attempt_reference
       JOIN payments_paymentobligation po ON po.id = pa.obligation_id
       JOIN quotes_quote q ON q.id = po.quote_id
       WHERE q.order_id = $1 AND wa.status = 'spent'
       ORDER BY wa.id`,
      [orderId],
    );
    expect(allocations.rows.map((row) => row.amount)).toEqual([60, 40]);
    const receipt = await client.query(
      `SELECT pr.id::int AS id, pr.amount, pr.telegram_payment_charge_id
       FROM payments_paymentreceipt pr
       JOIN payments_paymentobligation po ON po.id = pr.obligation_id
       JOIN quotes_quote q ON q.id = po.quote_id
       WHERE q.order_id = $1 AND po.kind = 'deposit'`,
      [orderId],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]).toMatchObject({
      amount: 325,
      telegram_payment_charge_id: "charge-decline-two-allocations",
    });

    const session = await createManagerSession("decline-portions-manager-981301");
    const path = `/admin/orders/order/${orderId}/decline/`;
    const page = await fetchAdminPage(state, path, session);
    const declined = await postAdminForm(state, path, session, page, {
      expected_version: "1",
      correlation_key: "decline-portions-key-981301",
    });
    expect(declined.status).toBe(302);

    const work = await client.query(
      `SELECT id, payload FROM outbox_outboxwork
       WHERE work_type = 'refund' AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(work.rows).toHaveLength(1);
    const workId = work.rows[0].id as number;
    expect(work.rows[0].payload).toMatchObject({
      portions: [
        {
          portion_key: `allocation:${allocations.rows[0].id}`,
          source: "wallet_allocation",
          wallet_allocation_id: allocations.rows[0].id,
          amount: 60,
        },
        {
          portion_key: `allocation:${allocations.rows[1].id}`,
          source: "wallet_allocation",
          wallet_allocation_id: allocations.rows[1].id,
          amount: 40,
        },
        {
          portion_key: `receipt:${receipt.rows[0].id}`,
          source: "telegram_receipt",
          payment_receipt_id: receipt.rows[0].id,
          telegram_payment_charge_id: "charge-decline-two-allocations",
          amount: 325,
        },
      ],
    });

    const portions = await client.query(
      `SELECT portion_key, status, amount, telegram_payment_charge_id,
              wallet_allocation_id::int AS wallet_allocation_id,
              payment_receipt_id::int AS payment_receipt_id
       FROM outbox_refundportion
       WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(portions.rows).toEqual([
      {
        portion_key: `allocation:${allocations.rows[0].id}`,
        status: "pending",
        amount: 60,
        telegram_payment_charge_id: "",
        wallet_allocation_id: allocations.rows[0].id,
        payment_receipt_id: null,
      },
      {
        portion_key: `allocation:${allocations.rows[1].id}`,
        status: "pending",
        amount: 40,
        telegram_payment_charge_id: "",
        wallet_allocation_id: allocations.rows[1].id,
        payment_receipt_id: null,
      },
      {
        portion_key: `receipt:${receipt.rows[0].id}`,
        status: "pending",
        amount: 325,
        telegram_payment_charge_id: "charge-decline-two-allocations",
        wallet_allocation_id: null,
        payment_receipt_id: receipt.rows[0].id,
      },
    ]);

    const duplicateAllocation = async (portionKey: string, allocationId: number) => {
      try {
        await client.query(
          `INSERT INTO outbox_refundportion
             (work_id, portion_key, telegram_payment_charge_id, amount, wallet_allocation_id, status, updated_at)
           VALUES ($1, $2, '', 60, $3, 'pending', now())`,
          [workId, portionKey, allocationId],
        );
        return null;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(
      await duplicateAllocation("duplicate-allocation", allocations.rows[0].id),
    ).toBe("23505");

    const duplicateReceipt = async (portionKey: string, receiptId: number) => {
      try {
        await client.query(
          `INSERT INTO outbox_refundportion
             (work_id, portion_key, telegram_payment_charge_id, amount, payment_receipt_id, status, updated_at)
           VALUES ($1, $2, 'charge-decline-two-allocations', 325, $3, 'pending', now())`,
          [workId, portionKey, receiptId],
        );
        return null;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(
      await duplicateReceipt("duplicate-receipt", receipt.rows[0].id),
    ).toBe("23505");

    const walletOnly = await seedReviewOrder(
      client,
      state,
      "981302",
      "decline-wallet-only",
      425,
    );
    await walletOnly.checkout();
    const walletPath = `/admin/orders/order/${walletOnly.orderId}/decline/`;
    const walletPage = await fetchAdminPage(state, walletPath, session);
    const walletDeclined = await postAdminForm(
      state,
      walletPath,
      session,
      walletPage,
      {
        expected_version: "1",
        correlation_key: "decline-wallet-only-981302",
      },
    );
    expect(walletDeclined.status).toBe(302);
    const walletPortions = await client.query(
      `SELECT p.amount, p.status,
              p.wallet_allocation_id::int AS wallet_allocation_id,
              p.payment_receipt_id
       FROM outbox_refundportion p
       JOIN outbox_outboxwork w ON w.id = p.work_id
       WHERE w.payload->>'order_reference' = $1`,
      [walletOnly.reference],
    );
    expect(walletPortions.rows).toHaveLength(1);
    expect(walletPortions.rows[0]).toMatchObject({
      amount: 425,
      status: "pending",
      payment_receipt_id: null,
    });
    expect(walletPortions.rows[0].wallet_allocation_id).toEqual(expect.any(Number));

    const starsOnly = await seedReviewOrder(
      client,
      state,
      "981303",
      "decline-stars-only",
      0,
    );
    const starsPayment = (await starsOnly.checkout())!;
    await starsPayment.settle();
    const starsPath = `/admin/orders/order/${starsOnly.orderId}/decline/`;
    const starsPage = await fetchAdminPage(state, starsPath, session);
    const starsDeclined = await postAdminForm(
      state,
      starsPath,
      session,
      starsPage,
      {
        expected_version: "1",
        correlation_key: "decline-stars-only-981303",
      },
    );
    expect(starsDeclined.status).toBe(302);
    const starsPortions = await client.query(
      `SELECT p.amount, p.status, p.telegram_payment_charge_id,
              p.wallet_allocation_id,
              p.payment_receipt_id::int AS payment_receipt_id
       FROM outbox_refundportion p
       JOIN outbox_outboxwork w ON w.id = p.work_id
       WHERE w.payload->>'order_reference' = $1`,
      [starsOnly.reference],
    );
    expect(starsPortions.rows).toHaveLength(1);
    expect(starsPortions.rows[0]).toMatchObject({
      amount: 425,
      status: "pending",
      telegram_payment_charge_id: "charge-decline-stars-only",
      wallet_allocation_id: null,
    });
    expect(starsPortions.rows[0].payment_receipt_id).toEqual(expect.any(Number));
  } finally {
    await client.end();
  }
}, 30_000);
