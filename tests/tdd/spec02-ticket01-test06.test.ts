import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Pre-checkout is routed synchronously while an earlier update for the same Customer is stalled", async () => {
  const state = readHarnessState();
  const customerId = "820106";
  const reference = "opaque-order-820106";
  const stalledUpdateId = 200106;
  const preCheckoutUpdateId = 200107;

  const sendUpdate = (body: Record<string, unknown>) =>
    fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": `retry-${body.update_id ?? "read"}`,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });

  await sendUpdate({ kind: "message", text: "/start" });

  const connection = {
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  };
  const client = new pg.Client(connection);
  const lockClient = new pg.Client(connection);
  await client.connect();
  await lockClient.connect();
  try {
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customer.rows[0].id, reference, "عنوان اولیه", "", "awaiting_review", "thesis_proposal", 1],
    );
    await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, purpose, reference, invoice_payload, amount_due,
          credit_applied, external_amount, currency, status, expires_at,
          approval_identity, created_at, updated_at)
       VALUES ($1, 'deposit', $2, $3, 425, 0, 425, 'XTR', 'active',
               now() + interval '30 minutes', '', now(), now())`,
      [customer.rows[0].id, "attempt-820106", "opaque-payload-820106"],
    );

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE reference = $1 FOR UPDATE",
      [reference],
    );

    const stalled = sendUpdate({
      update_id: stalledUpdateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: "عنوان ویرایش‌شده",
    }).catch(() => null);

    const deadline = Date.now() + 10_000;
    let receipt = false;
    while (Date.now() < deadline) {
      const inbox = await client.query(
        "SELECT completed_at FROM access_updateinbox WHERE update_id = $1",
        [stalledUpdateId],
      );
      if (inbox.rows.length === 1 && inbox.rows[0].completed_at === null) {
        receipt = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(receipt).toBe(true);

    const preCheckout = await sendUpdate({
      update_id: preCheckoutUpdateId,
      kind: "pre_checkout_query",
      currency: "XTR",
      total_amount: 425,
      invoice_payload: "opaque-payload-820106",
    });
    expect(preCheckout.status).toBe(200);
    expect(await preCheckout.json()).toEqual({ ok: true });

    const stored = await client.query(
      "SELECT result, completed_at FROM access_updateinbox WHERE update_id = $1",
      [preCheckoutUpdateId],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].result).toEqual({ ok: true });
    expect(stored.rows[0].completed_at).not.toBeNull();

    await lockClient.query("ROLLBACK");
    await stalled;
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
});
