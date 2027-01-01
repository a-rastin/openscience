import type pg from "pg";
import { expect } from "vitest";
import type { HarnessState } from "./state";

export const externalStarsPath = "/admin/reports/external-stars/";
export const settledValuePath = "/admin/reports/settled-value/";
export const walletCreditPath = "/admin/reports/wallet-credit/";

export function externalStarsRange(start: string, end = start): string {
  return `${externalStarsPath}?${new URLSearchParams({ start, end })}`;
}

export function settledValueRange(start: string, end = start): string {
  return `${settledValuePath}?${new URLSearchParams({ start, end })}`;
}

export function walletCreditRange(start: string, end = start): string {
  return `${walletCreditPath}?${new URLSearchParams({ start, end })}`;
}

export async function reportCustomer(client: pg.Client, telegramId: number) {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO access_customer
       (telegram_id, display_name, created_at, wallet_version)
     VALUES ($1, '', now(), 0) RETURNING id`,
    [telegramId],
  );
  return rows[0].id;
}

export async function reportReceipt(
  client: pg.Client,
  customerId: string,
  reference: string,
  amount: number,
  receivedAt: string,
  purpose = "top_up",
) {
  const { rows } = await client.query<{ id: string }>(
    `WITH attempt AS (
       INSERT INTO payments_paymentattempt
         (customer_id, purpose, reference, invoice_payload, amount_due, credit_applied,
          external_amount, currency, status, expires_at, updated_at, approval_identity,
          approval_delivery, release_document_reference)
       VALUES ($1, $5, $2, $2, $3, 0, $3, 'XTR', 'settled', now(), now(), '', '', '')
       RETURNING id
     )
     INSERT INTO payments_paymentreceipt
       (customer_id, attempt_id, purpose, currency, amount, credit_applied,
        invoice_payload, telegram_payment_charge_id, provider_payment_charge_id,
        evidence, created_at)
     SELECT $1, attempt.id, $5, 'XTR', $3, 0, $2, $2, '', '{}', $4 FROM attempt
     RETURNING id`,
    [customerId, reference, amount, receivedAt, purpose],
  );
  return rows[0].id;
}

export async function reportDepositOrder(client: pg.Client, customer: string, reference: string) {
  const { rows } = await client.query<{ id: string }>(
    `WITH new_order AS (
       INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'Test Order', '', 'thesis', 'awaiting_deposit', TRUE) RETURNING id
     ), selected_quote AS (
       INSERT INTO quotes_quote (order_id, option, total, duration)
       SELECT id, 'rush', 850, 3 FROM new_order RETURNING id
     ), obligations AS (
       INSERT INTO payments_paymentobligation (quote_id, kind, amount)
       SELECT selected_quote.id, kind, 425
       FROM selected_quote CROSS JOIN (VALUES ('deposit'), ('final_payment')) AS kinds(kind)
     )
     SELECT id FROM new_order`,
    [customer, reference],
  );
  return rows[0].id;
}

async function reportUpdate(
  state: HarnessState,
  sender: number,
  body: Record<string, unknown>,
) {
  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": String(sender),
    },
    body: JSON.stringify({ chat_type: "private", ...body }),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}

export async function startReportCheckout(
  state: HarnessState,
  sender: number,
  callback: string,
) {
  return reportUpdate(state, sender, { kind: "callback", text: callback });
}

export async function approveReportCheckout(
  state: HarnessState,
  sender: number,
  callback: string,
  charge: string,
  amount: number,
) {
  async function update(body: Record<string, unknown>) {
    return reportUpdate(state, sender, body);
  }

  const checkout = await update({ kind: "callback", text: callback });
  const invoice = {
    currency: "XTR",
    total_amount: amount,
    invoice_payload: checkout.invoice.payload,
  };
  expect(await update({ kind: "pre_checkout_query", id: `pre-${charge}`, ...invoice }))
    .toEqual({ ok: true });
  return (chargeId = charge) => update({
    kind: "successful_payment",
    telegram_payment_charge_id: chargeId,
    ...invoice,
  });
}

export async function dateReportReceipts(client: pg.Client, customer: string, receivedAt: string) {
  await client.query(
    "UPDATE payments_paymentreceipt SET created_at = $2 WHERE customer_id = $1",
    [customer, receivedAt],
  );
}

export async function deleteReportRefundWork(client: pg.Client, effectKey: string) {
  await client.query(
    `DELETE FROM outbox_refundportion
     WHERE work_id = (SELECT id FROM outbox_outboxwork WHERE effect_key = $1)`,
    [effectKey],
  );
  await client.query("DELETE FROM outbox_outboxwork WHERE effect_key = $1", [effectKey]);
}
