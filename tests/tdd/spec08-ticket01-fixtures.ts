import type pg from "pg";
import { expect } from "vitest";
import type { HarnessState } from "../harness/state";

export async function seedReviewOrder(
  client: pg.Client,
  state: HarnessState,
  sender: string,
  suffix: string,
  credit: number,
  offering = "thesis_proposal",
) {
  const reference = `review-order-${suffix}`;
  const update = async (body: Record<string, unknown>, from = sender) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": from,
      },
      body: JSON.stringify({ display_name: `Customer ${from}`, chat_type: "private", ...body }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect((await update({ kind: "message", text: "/start" })).status).toBe(200);
  const customer = await client.query("SELECT id FROM access_customer WHERE telegram_id = $1", [sender]);
  const customerId = customer.rows[0].id;
  const order = await client.query(
    `INSERT INTO orders_order (customer_id, reference, title, researcher_name, offering, state, intake_completed)
     VALUES ($1, $2, $3, 'Researcher', $4, 'awaiting_deposit', TRUE) RETURNING id`,
    [customerId, reference, `Title ${suffix}`, offering],
  );
  const orderId = order.rows[0].id;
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
  if (credit > 0) {
    await client.query(
      `WITH grant_row AS (
         INSERT INTO wallet_walletgrant (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, $3, '[]', now()) RETURNING id
       )
       INSERT INTO wallet_walletledgerentry (customer_id, grant_id, amount, created_at)
       SELECT $1, id, $3, now() FROM grant_row`,
      [customerId, `discount:review-${suffix}`, credit],
    );
  }

  const checkout = async () => {
    const started = await update({ kind: "callback", text: `pay:deposit:${reference}` });
    expect(started.status).toBe(200);
    if (credit === 425) {
      expect(started.body.view).toBe("order_detail");
      return;
    }
    const payment = {
      currency: "XTR",
      total_amount: 425 - credit,
      invoice_payload: started.body.invoice.payload,
    };
    const approved = await update({ kind: "pre_checkout_query", id: `pre-${suffix}`, ...payment });
    expect(approved).toEqual({ status: 200, body: { ok: true } });
    const settle = async () => {
      const result = await update({
        kind: "successful_payment",
        telegram_payment_charge_id: `charge-${suffix}`,
        ...payment,
      });
      expect(result.status).toBe(200);
    };
    return { settle, payload: payment.invoice_payload };
  };
  return { reference, orderId, customerId, update, checkout };
}
