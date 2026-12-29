import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Ready for Final Payment Order offers payment, paid awaiting delivery hides payment and does not claim delivery, and confirmed Revision shows its own deadline", async () => {
  const state = readHarnessState();
  const customerId = "709203";
  const displayName = "مشتری 709203";
  const reference = "opaque-order-709203";
  const title = "عنوان سفارش 709203";
  const persian = /[\u0600-\u06FF]/;
  const acceptedAt = "2027-01-07T12:00:00+00:00";
  const dueAt = "2027-01-10T12:00:00+00:00";
  const revisionConfirmedAt = "2027-01-11T08:30:00+00:00";
  const revisionDueAt = "2027-01-15T08:30:00+00:00";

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

  const buttonsOf = (body: Record<string, unknown>) =>
    Array.isArray(body.buttons)
      ? (body.buttons as Array<{ text?: string; action?: string }>)
      : [];

  const isPaymentButton = (button: { text?: string; action?: string }) =>
    /پرداخت|تسویه/.test(String(button.text ?? "")) &&
    /pay|payment|final/i.test(String(button.action ?? ""));

  await control("PUT", {
    memberships: { [customerId]: { status: "member" } },
  });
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
    const inserted = await client.query(
      "SELECT id FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(inserted.rows).toHaveLength(1);
    const internalId = String(inserted.rows[0].id);

    await client.query(
      "UPDATE orders_order SET state = $1, accepted_at = $2, due_at = $3 WHERE reference = $4",
      ["ready_for_final_payment", acceptedAt, dueAt, reference],
    );

    const ready = await openDetail();
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    const readyMessage = String(ready.body.message);
    const readyLines = readyMessage.split(/\n+/);
    const readyFinalPaymentLine = readyLines.find((line) =>
      /^تسویه.?حساب\s*[:：]/.test(line),
    );
    expect(readyFinalPaymentLine).toBeDefined();
    expect(readyFinalPaymentLine).toMatch(
      /پرداخت.?نشده|پرداخت نشده|تسویه.?نشده|باقی|در انتظار|بدهی/,
    );
    const readyPaymentButton = buttonsOf(ready.body).find(isPaymentButton);
    expect(readyPaymentButton).toBeDefined();
    expect(String(readyPaymentButton?.text)).toMatch(persian);
    expect(String(readyPaymentButton?.text)).toMatch(/پرداخت|تسویه/);
    expect(String(readyPaymentButton?.action)).toEqual(
      expect.stringContaining(reference),
    );
    expect(String(readyPaymentButton?.action)).not.toBe(internalId);
    expect(
      String(readyPaymentButton?.action).split(":").includes(internalId),
    ).toBe(false);

    await client.query(
      "UPDATE orders_order SET state = $1 WHERE reference = $2",
      ["paid_awaiting_delivery", reference],
    );

    const paid = await openDetail();
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    const paidMessage = String(paid.body.message);
    expect(buttonsOf(paid.body).some(isPaymentButton)).toBe(false);
    expect(
      buttonsOf(paid.body).some((button) =>
        /پرداخت/.test(String(button.text ?? "")),
      ),
    ).toBe(false);
    const paidLines = paidMessage.split(/\n+/);
    const paidFinalPaymentLine = paidLines.find((line) =>
      /^تسویه.?حساب\s*[:：]/.test(line),
    );
    expect(paidFinalPaymentLine).toBeDefined();
    expect(paidFinalPaymentLine).toMatch(
      /تسویه.?شده|پرداخت.?شده|پرداخت شده|انجام.?شده/,
    );
    expect(paidMessage).toMatch(/در انتظار تحویل/);
    expect(paidMessage).not.toMatch(
      /تحویل[\s\u200c-]*(?:داده[\s\u200c-]*)?(?:شد|گردید)/,
    );

    const columns = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'orders_order'",
    );
    const hasColumn = (name: string) =>
      columns.rows.some((row) => row.column_name === name);
    const revisionUpdates: string[] = [];
    const revisionValues: string[] = [];
    const setColumn = (column: string, value: string) => {
      revisionValues.push(value);
      revisionUpdates.push(`${column} = $${revisionValues.length}`);
    };
    if (hasColumn("revision_due_at")) {
      setColumn("revision_due_at", revisionDueAt);
    }
    if (hasColumn("revision_confirmed_at")) {
      setColumn("revision_confirmed_at", revisionConfirmedAt);
    }
    setColumn("state", "delivered");
    setColumn("accepted_at", acceptedAt);
    setColumn("due_at", dueAt);
    revisionValues.push(reference);
    await client.query(
      `UPDATE orders_order SET ${revisionUpdates.join(", ")} WHERE reference = $${revisionValues.length}`,
      revisionValues,
    );

    const revised = await openDetail();
    expect(revised.status).toBe(200);
    expect(revised.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    const revisedMessage = String(revised.body.message);
    const revisedLines = revisedMessage.split(/\n+/);
    const deliveryDeadlineLine = revisedLines.find(
      (line) => /مهلت تحویل/.test(line) && /۱۴۰۵\/۱۰\/۲۰/.test(line),
    );
    expect(deliveryDeadlineLine).toBeDefined();
    expect(deliveryDeadlineLine).toContain("۱۵:۳۰");
    const revisionDeadlineLine = revisedLines.find(
      (line) => /اصلاحیه/.test(line) && /۱۴۰۵\/۱۰\/۲۵/.test(line),
    );
    expect(revisionDeadlineLine).toBeDefined();
    expect(revisionDeadlineLine).toContain("۱۲:۰۰");
    expect(revisionDeadlineLine).not.toContain("۱۴۰۵/۱۰/۲۰");
  } finally {
    await client.end();
  }
});
