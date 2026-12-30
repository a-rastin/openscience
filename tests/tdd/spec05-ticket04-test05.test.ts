import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wallet shows confirmed credit in Persian and refreshes the balance without changing Price Offer, Quote or installments", async () => {
  const state = readHarnessState();
  const senderId = "95070451";
  const persian = /[\u0600-\u06FF]/;

  const control = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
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
        display_name: `مشتری ${senderId}`,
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

  await control("/__control/restart-server?wallet=production", "POST");
  try {
    await control("/__control", "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    const discount = await client.query(
      `INSERT INTO wallet_discountcode
         (code, amount, deadline, version, created_at, updated_at)
       VALUES ('CREDIT80UI', 80, NULL, 1, NOW(), NOW())
       RETURNING id::int AS id`,
    );
    const discountId = discount.rows[0].id as number;

    const started = await sendUpdate(
      { text: "intake:start:research_proposal" },
      "start-95070451",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    for (const [step, version, answer] of [
      ["university", 1, "دانشگاه تهران"],
      ["title", 2, "عنوان طرح"],
      ["study_type", 3, "review"],
      ["main_researcher", 4, "دکتر مریم احمدی"],
    ] as const) {
      expect(
        (
          await sendUpdate(
            { text: `intake:answer:${reference}:${step}:${version}`, answer },
            `${step}-95070451`,
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await sendUpdate(
          { text: `intake:answer:${reference}:other_researchers:5` },
          "others-95070451",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          { text: `intake:answer:${reference}:instructions:6` },
          "instructions-95070451",
        )
      ).status,
    ).toBe(200);
    const completed = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:7` },
      "discount-skip-95070451",
    );
    expect(completed.status).toBe(200);
    const offerReference = completed.body.price_offer.reference as string;
    const selected = await sendUpdate(
      { text: `select:${offerReference}:standard` },
      "select-standard-95070451",
    );
    expect(selected.status).toBe(200);
    expect(completed.body.price_offer).toMatchObject({
      reference: offerReference,
      order_reference: reference,
      standard: { total: 800, days: 7 },
      rush: { total: 950, days: 3 },
    });

    const snapshot = async () => {
      const result = await client.query(
        `SELECT
           (SELECT json_agg(json_build_object(
              'reference', reference, 'standard_total', standard_total,
              'standard_days', standard_days, 'rush_total', rush_total,
              'rush_days', rush_days))
            FROM quotes_priceoffer WHERE order_id = o.id) AS offers,
           (SELECT json_agg(json_build_object(
              'option', option, 'total', total, 'duration', duration))
            FROM quotes_quote WHERE order_id = o.id) AS quotes,
           (SELECT json_agg(json_build_object(
              'kind', kind, 'amount', amount) ORDER BY kind)
            FROM payments_paymentobligation po
            JOIN quotes_quote q ON q.id = po.quote_id
            WHERE q.order_id = o.id) AS obligations
         FROM orders_order o WHERE o.reference = $1`,
        [reference],
      );
      return result.rows[0];
    };
    const before = await snapshot();
    expect(before.quotes).toEqual([
      { option: "standard", total: 800, duration: 7 },
    ]);
    expect(before.obligations).toEqual([
      { kind: "deposit", amount: 400 },
      { kind: "final_payment", amount: 400 },
    ]);

    const wallet = await sendUpdate(
      { kind: "message", text: "/wallet" },
      "wallet-95070451",
    );
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 0, allocated: 0 },
    });
    expect(wallet.body.buttons).toContainEqual(
      expect.objectContaining({ action: "wallet:redeem" }),
    );
    const prompt = await sendUpdate(
      { text: "wallet:redeem" },
      "wallet-redeem-95070451",
    );
    expect(prompt.status).toBe(200);
    expect(prompt.body.message).toMatch(persian);

    const redeemed = await sendUpdate(
      { kind: "message", text: "CREDIT80UI" },
      "wallet-code-95070451",
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({
      view: "wallet",
      balance: { available: 80, allocated: 0 },
      redemption: {
        status: "confirmed",
        code: "CREDIT80UI",
        credit: 80,
      },
    });
    expect(redeemed.body.message).toMatch(persian);
    expect(redeemed.body.message).toContain(
      "کد تخفیف پذیرفته شد و 80 استار به کیف پول شما اضافه شد.",
    );
    expect(redeemed.body.message).toMatch(/قابل استفاده[^\n]*80/);

    const refreshed = await sendUpdate(
      { kind: "message", text: "/wallet" },
      "wallet-refreshed-95070451",
    );
    expect(refreshed.body).toMatchObject({
      view: "wallet",
      balance: { available: 80, allocated: 0 },
    });
    expect(await snapshot()).toEqual(before);

    const redeemedRows = await client.query(
      `SELECT r.amount, r.offering_scope, g.source_reference
       FROM wallet_discountcoderedemption r
       JOIN wallet_walletgrant g ON g.id = r.grant_id
       WHERE r.discount_code_id = $1`,
      [discountId],
    );
    expect(redeemedRows.rows).toEqual([
      { amount: 80, offering_scope: [], source_reference: `discount:${discountId}` },
    ]);
  } finally {
    await client.end();
    await control("/__control/restart-server", "POST");
  }
}, 60_000);
