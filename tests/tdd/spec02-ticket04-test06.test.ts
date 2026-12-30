import { readFileSync } from "node:fs";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("An injected exception never exposes its token, payment secret, private path or traceback over private HTTP", async () => {
  const state = readHarnessState();
  const senderId = "840461";
  const reference = "opaque-order-840461";
  const initialTitle = "عنوان اولیه 840461";
  const failingTitle = "عنوان خطای تزریقی 840461";
  const paymentSecret = "payment-secret-840461-charge";
  const privatePath = "/srv/private/840461/answer.pdf";
  const exceptionText = "injected-database-failure-840461";
  const forbidden = [
    state.botApiToken,
    state.telegramBotToken,
    paymentSecret,
    privatePath,
    exceptionText,
    "Traceback",
    "RuntimeError",
    "RAISE EXCEPTION",
    "plpgsql",
  ];

  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
        ...(typeof body.update_id === "number"
          ? { "X-Telegram-Update-Id": String(body.update_id) }
          : {}),
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, text: await response.text() };
  };

  expect(
    (
      await sendUpdate(
        { kind: "message", text: "/start" },
        "start-840461",
      )
    ).status,
  ).toBe(200);

  let withUpdateId = { status: 0, text: "" };
  let withoutUpdateId = { status: 0, text: "" };
  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        customer.rows[0].id,
        reference,
        initialTitle,
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    const failureMessage = [
      exceptionText,
      `token=${state.botApiToken}`,
      `telegram=${state.telegramBotToken}`,
      `payment_secret=${paymentSecret}`,
      `path=${privatePath}`,
    ].join(" ");
    await client.query(`
      CREATE OR REPLACE FUNCTION fail_spec02_t04_secret() RETURNS trigger AS $$
      BEGIN
        IF NEW.title = '${failingTitle}' THEN
          RAISE EXCEPTION '${failureMessage}';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await client.query(
      "CREATE TRIGGER fail_spec02_t04_secret_trigger BEFORE UPDATE ON orders_order FOR EACH ROW EXECUTE FUNCTION fail_spec02_t04_secret()",
    );

    const edit = {
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: failingTitle,
    };
    withUpdateId = await sendUpdate(
      { ...edit, update_id: 240461 },
      "retry-840461-injected",
    );
    expect(withUpdateId.status).toBe(503);
    expect(JSON.parse(withUpdateId.text)).toEqual({
      reason: "temporary_failure",
      action: "retry_with_same_request",
    });

    withoutUpdateId = await sendUpdate(
      edit,
      "retry-840461-injected-direct",
    );
    expect(withoutUpdateId.status).toBe(503);
    expect(JSON.parse(withoutUpdateId.text)).toEqual({
      reason: "temporary_failure",
      action: "retry_with_same_request",
    });

    const pending = await client.query(
      "SELECT completed_at, result FROM access_updateinbox WHERE update_id = $1",
      [240461],
    );
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0].completed_at).toBeNull();
    expect(pending.rows[0].result).toBeNull();

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: initialTitle, version: 1 }]);
  } finally {
    await client.query(
      "DROP TRIGGER IF EXISTS fail_spec02_t04_secret_trigger ON orders_order",
    );
    await client.query("DROP FUNCTION IF EXISTS fail_spec02_t04_secret()");
    await client.end();
  }

  const log = readFileSync(state.logFile, "utf8");
  for (const fragment of forbidden) {
    expect(withUpdateId.text).not.toContain(fragment);
    expect(withoutUpdateId.text).not.toContain(fragment);
    expect(log).not.toContain(fragment);
  }
});
