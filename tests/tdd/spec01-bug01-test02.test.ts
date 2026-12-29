import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Incoming payment evidence and refund requests are durably recorded independently of membership", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const senderId = "811001";
  const displayName = "مشتری 811001";
  const paymentEvidence = {
    kind: "successful_payment",
    display_name: displayName,
    chat_type: "private",
    currency: "XTR",
    total_amount: 425,
    invoice_payload: "deposit-order-811001",
    telegram_payment_charge_id: "charge-811001",
    provider_payment_charge_id: "provider-charge-811001",
    subscription_expiration_date: 1893456000,
    order_info: { name: "مشتری", phone_number: "+989120000000" },
  };
  const refundEvidence = {
    kind: "refund_request",
    display_name: displayName,
    chat_type: "private",
    refund_id: "refund-811001",
    telegram_payment_charge_id: "charge-811001",
    currency: "XTR",
    total_amount: 425,
    invoice_payload: "deposit-order-811001",
  };

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (payload: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify(payload),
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
    await control("PUT", { memberships: { [senderId]: { status: "left" } } });
    const paymentResponse = await sendUpdate(paymentEvidence);
    expect(paymentResponse.status).toBe(200);
    expect(paymentResponse.body).toEqual(acknowledgement);
    expect((await control("GET")).calls).toEqual([]);

    await control("PUT", { memberships: { [senderId]: { mode: "timeout" } } });
    const refundResponse = await sendUpdate(refundEvidence);
    expect(refundResponse.status).toBe(200);
    expect(refundResponse.body).toEqual(acknowledgement);
    expect((await control("GET")).calls).toEqual([]);

    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id;

    const events = await client.query(
      `SELECT kind, currency, total_amount::int AS total_amount, invoice_payload,
              telegram_payment_charge_id, provider_payment_charge_id,
              refund_id, payload
       FROM payments_paymentevent
       WHERE customer_id = $1
       ORDER BY id`,
      [customerId],
    );
    expect(events.rows).toEqual([
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-order-811001",
        telegram_payment_charge_id: "charge-811001",
        provider_payment_charge_id: "provider-charge-811001",
        refund_id: "",
        payload: paymentEvidence,
      },
      {
        kind: "refund_request",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-order-811001",
        telegram_payment_charge_id: "charge-811001",
        provider_payment_charge_id: "",
        refund_id: "refund-811001",
        payload: refundEvidence,
      },
    ]);
  } finally {
    await client.end();
  }
});
