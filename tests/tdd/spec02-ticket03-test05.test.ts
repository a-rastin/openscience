import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Distinct valid Telegram charge IDs remain independently recordable and events without a charge ID do not collapse", async () => {
  const state = readHarnessState();
  const customerId = "830305";
  const acknowledgement = { message: "درخواست شما دریافت شد." };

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
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "start-830305"))
      .status,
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
    const events = [
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-a-830305",
        telegram_payment_charge_id: "charge-830305-a",
      },
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-b-830305",
        telegram_payment_charge_id: "charge-830305-b",
      },
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-blank-1-830305",
      },
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-blank-2-830305",
      },
    ];
    for (const [index, event] of events.entries()) {
      const response = await sendUpdate(event, `retry-830305-${index}`);
      expect(response.status).toBe(200);
      expect(response.body).toEqual(acknowledgement);
    }

    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    const stored = await client.query(
      `SELECT invoice_payload, telegram_payment_charge_id
       FROM payments_paymentevent
       WHERE customer_id = $1
       ORDER BY id`,
      [customer.rows[0].id],
    );
    expect(stored.rows).toEqual([
      {
        invoice_payload: "deposit-a-830305",
        telegram_payment_charge_id: "charge-830305-a",
      },
      {
        invoice_payload: "deposit-b-830305",
        telegram_payment_charge_id: "charge-830305-b",
      },
      {
        invoice_payload: "deposit-blank-1-830305",
        telegram_payment_charge_id: "",
      },
      {
        invoice_payload: "deposit-blank-2-830305",
        telegram_payment_charge_id: "",
      },
    ]);
  } finally {
    await client.end();
  }
});
