import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

function sendUpdate(
  state: ReturnType<typeof readHarnessState>,
  sender: string,
  body: Record<string, unknown>,
  options: { retryKey?: string; updateId?: number } = {},
) {
  const updateId = options.updateId ?? Math.floor(Date.now() / 1000);
  return fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": sender,
      ...(options.retryKey === undefined
        ? {}
        : { "Idempotency-Key": options.retryKey }),
    },
    body: JSON.stringify({
      display_name: `مشتری ${sender}`,
      chat_type: "private",
      ...body,
    }),
  });
}

test("A Customer submits nonblank revision text from delivered Order history and receives the eligibility result", async () => {
  const state = readHarnessState();
  const senderId = "101001";
  const orderReference = "revision-order-101001";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const submittedAt = "2026-10-01T12:00:00Z";
  const persian = /[\u0600-\u06FF]/;

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
    }),
  });
  expect(control.ok).toBe(true);
  const clock = await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now: submittedAt }),
  });
  expect(clock.ok).toBe(true);

  const started = await sendUpdate(
    state,
    senderId,
    { kind: "message", text: "/start" },
    { retryKey: "spec10-01-start" },
  );
  expect(started.status).toBe(200);

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, orderReference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 400, 4)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'paid')`,
      [quote.rows[0].id],
    );
    const archive = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [orderId, "revision-archive-101001"],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 501, $4)`,
      [orderId, archive.rows[0].id, Number(senderId), firstSendAt],
    );

    const history = await sendUpdate(
      state,
      senderId,
      { kind: "callback", text: "view:order_history" },
    );
    expect(history.status).toBe(200);
    const historyBody = await history.json();
    const requestButton = (historyBody.buttons ?? []).find(
      (button: { action?: string }) =>
        button.action === `revision:start:${orderReference}`,
    );
    expect(requestButton, JSON.stringify(historyBody)).toBeTruthy();

    const prompt = await sendUpdate(state, senderId, {
      kind: "callback",
      text: `revision:start:${orderReference}`,
    });
    expect(prompt.status).toBe(200);
    const promptBody = await prompt.json();
    expect(promptBody).toMatchObject({ view: "revision_prompt" });
    expect(String(promptBody.message)).toMatch(persian);

    const submitted = await sendUpdate(
      state,
      senderId,
      { kind: "message", text: "لطفاً نتیجه را اصلاح کنید" },
      { retryKey: "spec10-01-submit" },
    );
    expect(submitted.status).toBe(200);
    const body = await submitted.json();
    expect(body).toMatchObject({
      version: 1,
      eligibility: "free",
      fee: 0,
      next_action: "await_confirmation",
      revision: {
        version: 1,
        submitted_at: submittedAt,
        eligibility: "free",
        fee: 0,
        status: "awaiting_confirmation",
        order_reference: orderReference,
        next_action: "await_confirmation",
      },
    });
    expect(typeof body.reference).toBe("string");
    expect(body.revision.reference).toBe(body.reference);
    expect(String(body.message)).toMatch(persian);
    expect(String(body.message)).toMatch(/اصلاحیه/);

    const revisions = await client.query(
      `SELECT id::int AS id, reference, fee, status, eligibility, version,
              submitted_at, request_text, document_reference
       FROM revisions_revision WHERE order_id = $1`,
      [orderId],
    );
    expect(revisions.rows).toHaveLength(1);
    expect(revisions.rows[0]).toMatchObject({
      reference: body.reference,
      fee: 0,
      status: "awaiting_confirmation",
      eligibility: "free",
      version: 1,
      submitted_at: new Date(submittedAt),
      request_text: "لطفاً نتیجه را اصلاح کنید",
      document_reference: "",
    });

    const intact = await client.query(
      `SELECT o.state, o.version, o.title, q.option, q.total, q.duration,
              array_agg(ob.kind || ':' || ob.status ORDER BY ob.kind) AS obligations
       FROM orders_order o
       JOIN quotes_quote q ON q.order_id = o.id
       JOIN payments_paymentobligation ob ON ob.quote_id = q.id
       WHERE o.id = $1
       GROUP BY o.id, q.id`,
      [orderId],
    );
    expect(intact.rows).toEqual([
      {
        state: "delivered",
        version: 2,
        title: "پایان‌نامه",
        option: "standard",
        total: 400,
        duration: 4,
        obligations: ["deposit:paid", "final_payment:paid"],
      },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
