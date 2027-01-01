import type pg from "pg";

export const externalStarsPath = "/admin/reports/external-stars/";

export function externalStarsRange(start: string, end = start): string {
  return `${externalStarsPath}?${new URLSearchParams({ start, end })}`;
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
) {
  const { rows } = await client.query<{ id: string }>(
    `WITH attempt AS (
       INSERT INTO payments_paymentattempt
         (customer_id, purpose, reference, invoice_payload, amount_due, credit_applied,
          external_amount, currency, status, expires_at, updated_at, approval_identity,
          approval_delivery, release_document_reference)
       VALUES ($1, 'top_up', $2, $2, $3, 0, $3, 'XTR', 'settled', now(), now(), '', '', '')
       RETURNING id
     )
     INSERT INTO payments_paymentreceipt
       (customer_id, attempt_id, purpose, currency, amount, credit_applied,
        invoice_payload, telegram_payment_charge_id, provider_payment_charge_id,
        evidence, created_at)
     SELECT $1, attempt.id, 'top_up', 'XTR', $3, 0, $2, $2, '', '{}', $4 FROM attempt
     RETURNING id`,
    [customerId, reference, amount, receivedAt],
  );
  return rows[0].id;
}
