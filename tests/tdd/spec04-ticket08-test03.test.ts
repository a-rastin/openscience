import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Supplied Discount Code is redeemed for the verified Customer through the shared action and shown without reducing Price Offer totals", async () => {
  const state = readHarnessState();
  const senderId = "940821";
  const code = "WELCOME100";
  const resultMessage =
    "کد تخفیف پذیرفته شد و ۱۰۰ استار به کیف پول شما اضافه شد.";
  const instructions = "لطفاً منابع را با سبک ونکوور اضافه کنید.";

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
        display_name: "مشتری 940821",
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const answer = async (
    reference: string,
    step: string,
    version: number,
    value: string | null,
    retryKey: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}`,
    };
    if (value !== null) body.answer = value;
    return sendUpdate(body, retryKey);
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
    await control("/__control/wallet", "PUT", {
      codes: {
        [code]: {
          status: "confirmed",
          credit: 100,
          message: resultMessage,
        },
      },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      "start-940821",
    );
    const started = await sendUpdate(
      { text: "intake:start:research_proposal" },
      "start-research-940821",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["title", 2, "عنوان طرح تحقیقاتی"],
      ["study_type", 3, "cohort"],
      ["main_researcher", 4, "دکتر سارا کریمی"],
    ] as const) {
      const response = await answer(
        reference,
        step,
        version,
        value,
        `${step}-940821`,
      );
      expect(response.status).toBe(200);
    }
    const othersSkipped = await answer(
      reference,
      "other_researchers",
      5,
      null,
      "others-940821",
    );
    expect(othersSkipped.status).toBe(200);
    expect(othersSkipped.body.draft.step).toBe("instructions");

    const instructionsAccepted = await answer(
      reference,
      "instructions",
      6,
      instructions,
      "instructions-940821",
    );
    expect(instructionsAccepted.status).toBe(200);
    expect(instructionsAccepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
      question: {
        step: "discount_code",
        prompt: "کد تخفیف خود را وارد کنید",
        required: false,
      },
    });

    const redeemed = await sendUpdate(
      { kind: "message", text: code },
      "discount-code-940821",
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "research_proposal",
        step: "completed",
        version: 8,
        answers: {
          instructions,
          discount_code: code,
        },
      },
      redemption: {
        status: "confirmed",
        code,
        credit: 100,
        message: resultMessage,
      },
    });
    expect(redeemed.body.message).toContain(resultMessage);
    expect(redeemed.body.message).toContain("فرم سفارش تکمیل شد.");

    const wallet = await control("/__control/wallet", "GET");
    expect(wallet.grants).toBe(1);
    expect(wallet.calls).toHaveLength(1);
    const storedCustomer = await client.query(
      `SELECT c.id::int AS id, c.telegram_id::text AS telegram_id
       FROM access_customer c
       WHERE c.telegram_id = $1`,
      [senderId],
    );
    expect(wallet.calls[0]).toMatchObject({
      code,
      customer_id: storedCustomer.rows[0].id,
      telegram_id: senderId,
    });
    expect(wallet.calls[0].idempotency_key).toEqual(expect.any(String));
    expect(wallet.calls[0].idempotency_key.length).toBeGreaterThan(0);
    expect(wallet.calls[0].idempotency_key.length).toBeLessThanOrEqual(255);

    const stored = await client.query(
      `SELECT d.discount_redemption, o.intake_completed
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows[0].intake_completed).toBe(true);
    expect(stored.rows[0].discount_redemption).toMatchObject({
      status: "confirmed",
      code,
      credit: 100,
      message: resultMessage,
      idempotency_key: wallet.calls[0].idempotency_key,
    });

    const priceOffer = await sendUpdate(
      { text: `price_offer:${reference}` },
      "price-offer-940821",
    );
    expect(priceOffer.status).toBe(200);
    expect(priceOffer.body).toMatchObject({
      view: "price_offer",
      price_offer: {
        order_reference: reference,
        standard: { total: 800, days: 7 },
        rush: { total: 950, days: 3 },
      },
    });
  } finally {
    await client.end();
  }
});
