import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Completing a master's thesis proposal through the bot shows current standard and Rush totals with durations", async () => {
  const state = readHarnessState();
  const senderId = "940901";
  const persian = /[\u0600-\u06FF]/;

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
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
        display_name: "مشتری 940901",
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
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate({ kind: "message", text: "/start" }, "start-940901");
    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-proposal-940901",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["degree", 2, "masters"],
      ["major", 3, "مهندسی برق"],
      ["title", 4, "عنوان پروپوزال کارشناسی ارشد"],
      ["study_type", 5, "cohort"],
      ["student", 6, "علی رضایی"],
      ["supervisors", 7, "دکتر مریم احمدی"],
    ] as const) {
      const answered = await sendUpdate(
        { text: `intake:answer:${reference}:${step}:${version}`, answer: value },
        `answer-${step}-940901`,
      );
      expect(answered.status).toBe(200);
    }
    expect(
      (
        await sendUpdate(
          { text: `intake:answer:${reference}:advisors:8` },
          "skip-advisors-940901",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          { text: `intake:answer:${reference}:instructions:9` },
          "skip-instructions-940901",
        )
      ).status,
    ).toBe(200);
    const completed = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:10` },
      "skip-discount-940901",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "thesis_proposal",
        step: "completed",
        version: 11,
      },
      price_offer: {
        order_reference: reference,
        reference: expect.any(String),
        standard: { total: 700, days: 7 },
        rush: { total: 850, days: 3 },
      },
    });
    expect(completed.body.message).toContain("فرم سفارش تکمیل شد.");
    expect(completed.body.message).toMatch(persian);
    expect(completed.body.message).toMatch(/عادی[^\n]*700[^\n]*7/);
    expect(completed.body.message).toMatch(/فوری[^\n]*850[^\n]*3/);
    const offerReference = completed.body.price_offer.reference as string;
    expect(completed.body.buttons).toEqual([
      {
        text: "انتخاب عادی",
        action: `select:${offerReference}:standard`,
      },
      {
        text: "انتخاب فوری",
        action: `select:${offerReference}:rush`,
      },
    ]);

    const stored = await client.query(
      `SELECT o.state, o.intake_completed, d.status,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes,
              (SELECT count(*)::int FROM quotes_priceoffer p
               WHERE p.order_id = o.id) AS offers
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      {
        state: "awaiting_selection",
        intake_completed: true,
        status: "completed",
        quotes: 0,
        offers: 1,
      },
    ]);
  } finally {
    await client.end();
  }
});
