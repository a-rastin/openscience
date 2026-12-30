import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Resuming a completed form after cache loss allows Rush selection while a new form starts without altering that Order", async () => {
  const state = readHarnessState();
  const senderId = "940906";

  const control = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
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
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: "مشتری 940906",
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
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
    await control("/__control", "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      "start-940906",
    );
    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-proposal-940906",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    for (const [step, version, value] of [
      ["university", 1, "دانشگاه شیراز"],
      ["degree", 2, "masters"],
      ["major", 3, "فیزیک"],
      ["title", 4, "پروپوزال قابل ازسرگیری"],
      ["study_type", 5, "cohort"],
      ["student", 6, "مریم رضایی"],
      ["supervisors", 7, "دکتر علی محمدی"],
    ] as const) {
      expect(
        (
          await sendUpdate(
            {
              text: `intake:answer:${reference}:${step}:${version}`,
              answer: value,
            },
            `answer-${step}-940906`,
          )
        ).status,
      ).toBe(200);
    }
    for (const [step, version] of [
      ["advisors", 8],
      ["instructions", 9],
    ] as const) {
      expect(
        (
          await sendUpdate(
            { text: `intake:answer:${reference}:${step}:${version}` },
            `skip-${step}-940906`,
          )
        ).status,
      ).toBe(200);
    }
    const completed = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:10` },
      "skip-discount-940906",
    );
    expect(completed.status).toBe(200);
    expect(completed.body.price_offer).toMatchObject({
      order_reference: reference,
      standard: { total: 700, days: 7 },
      rush: { total: 850, days: 3 },
    });

    await control("/__control/restart-server", "POST");

    const resumed = await sendUpdate(
      { text: `intake:resume:${reference}` },
      "resume-completed-940906",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      view: "price_offer",
      message: expect.stringContaining("فرم سفارش تکمیل شد."),
      price_offer: {
        order_reference: reference,
        reference: expect.any(String),
        standard: { total: 700, days: 7 },
        rush: { total: 850, days: 3 },
      },
    });
    expect(resumed.body.message).toMatch(/عادی[^\n]*700[^\n]*7/);
    expect(resumed.body.message).toMatch(/فوری[^\n]*850[^\n]*3/);
    const offerReference = resumed.body.price_offer.reference as string;
    expect(resumed.body.buttons).toEqual([
      {
        text: "انتخاب عادی",
        action: `select:${offerReference}:standard`,
      },
      {
        text: "انتخاب فوری",
        action: `select:${offerReference}:rush`,
      },
    ]);

    const selected = await sendUpdate(
      { text: `select:${offerReference}:rush` },
      "select-rush-940906",
    );
    expect(selected.status).toBe(200);
    expect(selected.body).toMatchObject({
      view: "quote",
      quote: {
        order_reference: reference,
        option: "rush",
        total: 850,
        duration: 3,
        deposit: 425,
        final_payment: 425,
      },
    });

    const orderState = await client.query(
      `SELECT o.id::int AS order_id, o.state,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes,
              (SELECT count(*)::int FROM orders_intakeanswer a
               JOIN orders_intakedraft d ON d.id = a.draft_id
               WHERE d.order_id = o.id) AS answers
       FROM orders_order o
       WHERE o.reference = $1`,
      [reference],
    );
    const oldOrder = orderState.rows[0];
    expect(oldOrder).toMatchObject({
      state: "awaiting_deposit",
      quotes: 1,
    });
    expect(oldOrder.answers).toBeGreaterThanOrEqual(10);

    const obligations = await client.query(
      `SELECT p.kind, p.amount, p.status
       FROM payments_paymentobligation p
       JOIN quotes_quote q ON q.id = p.quote_id
       WHERE q.order_id = $1
       ORDER BY p.kind`,
      [oldOrder.order_id],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 425, status: "unpaid" },
      { kind: "final_payment", amount: 425, status: "unpaid" },
    ]);

    const fresh = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-fresh-940906",
    );
    expect(fresh.status).toBe(200);
    expect(fresh.body.draft).toMatchObject({
      offering: "thesis_proposal",
      step: "university",
      version: 1,
      answers: {},
    });
    expect(fresh.body.draft.reference).not.toBe(reference);

    const afterFresh = await client.query(
      `SELECT o.id::int AS order_id, o.state,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes,
              (SELECT count(*)::int FROM orders_intakeanswer a
               JOIN orders_intakedraft d ON d.id = a.draft_id
               WHERE d.order_id = o.id) AS answers
       FROM orders_order o
       WHERE o.reference = $1`,
      [reference],
    );
    expect(afterFresh.rows[0]).toEqual(oldOrder);
    const afterObligations = await client.query(
      `SELECT p.kind, p.amount, p.status
       FROM payments_paymentobligation p
       JOIN quotes_quote q ON q.id = p.quote_id
       WHERE q.order_id = $1
       ORDER BY p.kind`,
      [oldOrder.order_id],
    );
    expect(afterObligations.rows).toEqual(obligations.rows);
  } finally {
    await client.end();
  }
});
