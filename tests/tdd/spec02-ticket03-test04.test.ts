import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent and repeated successful payment evidence with one Telegram charge ID leaves one accepted record and ignores conflicting evidence", async () => {
  const state = readHarnessState();
  const customerId = "830304";
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const chargeId = "charge-830304";
  const payment = {
    kind: "successful_payment",
    display_name: `مشتری ${customerId}`,
    chat_type: "private",
    currency: "XTR",
    total_amount: 425,
    invoice_payload: "deposit-order-830304",
    telegram_payment_charge_id: chargeId,
    provider_payment_charge_id: "provider-charge-830304",
  };
  const conflicting = {
    ...payment,
    total_amount: 999,
    invoice_payload: "conflicting-payload-830304",
    provider_payment_charge_id: "provider-conflict-830304",
  };

  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (
      await sendUpdate(
        {
          display_name: `مشتری ${customerId}`,
          chat_type: "private",
          kind: "message",
          text: "/start",
        },
        "start-830304",
      )
    ).status,
  ).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const concurrent = await Promise.all([
      sendUpdate(payment, "retry-830304-payment-a"),
      sendUpdate(payment, "retry-830304-payment-b"),
    ]);
    for (const result of concurrent) {
      expect(result.status).toBe(200);
      expect(result.body).toEqual(acknowledgement);
    }

    const conflict = await sendUpdate(
      conflicting,
      "retry-830304-payment-conflict",
    );
    expect(conflict.status).toBe(200);
    expect(conflict.body).toEqual(acknowledgement);

    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);

    const repeated = await sendUpdate(payment, "retry-830304-payment-c");
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual(acknowledgement);

    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    const events = await client.query(
      `SELECT kind, currency, total_amount::int AS total_amount,
              invoice_payload, telegram_payment_charge_id,
              provider_payment_charge_id, payload
       FROM payments_paymentevent
       WHERE customer_id = $1
       ORDER BY id`,
      [customer.rows[0].id],
    );
    expect(events.rows).toEqual([
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-order-830304",
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: "provider-charge-830304",
        payload: expect.objectContaining(payment),
      },
    ]);
    expect(events.rows[0].payload.retry_key).toMatch(
      /^retry-830304-payment-[ab]$/,
    );
  } finally {
    await client.end();
  }
});
