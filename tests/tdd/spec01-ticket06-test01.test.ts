import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Awaiting review Order shows settled Deposit and outstanding Final Payment without a delivery deadline, then shows the agreed deadline after Manager Acceptance", async () => {
  const state = readHarnessState();
  const customerId = "709001";
  const displayName = "مشتری 709001";
  const reference = "opaque-order-709001";
  const title = "عنوان سفارش 709001";
  const persian = /[\u0600-\u06FF]/;
  const acceptedAt = "2027-01-07T12:00:00+00:00";
  const dueAt = "2027-01-10T12:00:00+00:00";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const openDetail = () =>
    sendUpdate({ kind: "callback", text: `order:${reference}` });

  await control("PUT", { memberships: { [customerId]: { status: "member" } } });
  const started = await sendUpdate({ kind: "message", text: "/start" });
  expect(started.status).toBe(200);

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
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4)",
      [customer.rows[0].id, reference, title, ""],
    );

    const columns = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'orders_order'",
    );
    const hasColumn = (name: string) =>
      columns.rows.some((row) => row.column_name === name);
    if (hasColumn("state")) {
      await client.query(
        "UPDATE orders_order SET state = $1 WHERE reference = $2",
        ["awaiting_review", reference],
      );
    }

    const awaiting = await openDetail();
    expect(awaiting.status).toBe(200);
    expect(awaiting.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    const awaitingMessage = String(awaiting.body.message);
    const awaitingLines = awaitingMessage.split(/\n+/);
    const depositLine = awaitingLines.find((line) =>
      /پیش.?پرداخت/.test(line),
    );
    const finalPaymentLine = awaitingLines.find((line) =>
      /تسویه.?حساب/.test(line),
    );
    expect(depositLine).toBeDefined();
    expect(depositLine).toMatch(/تسویه.?شده|پرداخت.?شده|پرداخت شده|انجام.?شده/);
    expect(finalPaymentLine).toBeDefined();
    expect(finalPaymentLine).toMatch(
      /پرداخت.?نشده|پرداخت نشده|تسویه.?نشده|باقی|در انتظار|بدهی/,
    );
    expect(awaitingMessage).not.toMatch(/مهلت/);
    expect(awaitingMessage).not.toContain("۱۴۰۵/۱۰/۲۰");

    await client.query(
      "UPDATE orders_order SET state = $1, accepted_at = $2, due_at = $3 WHERE reference = $4",
      ["accepted", acceptedAt, dueAt, reference],
    );

    const accepted = await openDetail();
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    const acceptedMessage = String(accepted.body.message);
    expect(acceptedMessage).toContain("۱۴۰۵/۱۰/۲۰");
    expect(acceptedMessage).toContain("۱۵:۳۰");
  } finally {
    await client.end();
  }
});
