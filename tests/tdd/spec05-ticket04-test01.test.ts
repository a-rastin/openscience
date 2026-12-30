import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Race two eligible Customers using the same 80-Star code through intake and Wallet grants one 80-Star redemption", async () => {
  const state = readHarnessState();
  const intakeSender = "95070401";
  const walletSender = "95070402";
  const code = "THESIS80RACE";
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
    senderId: string,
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

  const answer = async (
    senderId: string,
    reference: string,
    step: string,
    version: number,
    value: string | null,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}`,
    };
    if (value !== null) body.answer = value;
    const response = await sendUpdate(
      senderId,
      body,
      `${step}-${senderId}`,
    );
    expect(response.status).toBe(200);
    return response;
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
      memberships: {
        [intakeSender]: { status: "member" },
        [walletSender]: { status: "member" },
      },
    });

    const discount = await client.query(
      `INSERT INTO wallet_discountcode
         (code, amount, deadline, version, created_at, updated_at)
       VALUES ($1, 80, NULL, 1, NOW(), NOW())
       RETURNING id::int AS id`,
      [code],
    );
    const discountId = discount.rows[0].id as number;
    await client.query(
      `INSERT INTO wallet_discountcode_offering_scope
         (discountcode_id, offering_id)
       SELECT $1, id FROM catalog_offering WHERE key = 'thesis'`,
      [discountId],
    );

    const started = await sendUpdate(
      intakeSender,
      { text: "intake:start:research_proposal" },
      "start-research-95070401",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["title", 2, "عنوان طرح"],
      ["study_type", 3, "review"],
      ["main_researcher", 4, "دکتر مریم احمدی"],
    ] as const) {
      await answer(intakeSender, reference, step, version, value);
    }
    await answer(intakeSender, reference, "other_researchers", 5, null);
    await answer(
      intakeSender,
      reference,
      "instructions",
      6,
      "توضیحات تکمیلی",
    );

    const wallet = await sendUpdate(
      walletSender,
      { kind: "message", text: "/wallet" },
      "wallet-95070402",
    );
    expect(wallet.status).toBe(200);
    expect(wallet.body.buttons).toContainEqual(
      expect.objectContaining({ action: "wallet:redeem" }),
    );
    const prompt = await sendUpdate(
      walletSender,
      { text: "wallet:redeem" },
      "wallet-redeem-95070402",
    );
    expect(prompt.status).toBe(200);
    expect(prompt.body.message).toMatch(persian);

    const [intakeResult, walletResult] = await Promise.all([
      sendUpdate(
        intakeSender,
        { kind: "message", text: code },
        "discount-race-intake-95070401",
      ),
      sendUpdate(
        walletSender,
        { kind: "message", text: code },
        "discount-race-wallet-95070402",
      ),
    ]);
    const results = [intakeResult, walletResult];
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    const winner = results.find((result) => result.status === 200)!;
    const loser = results.find((result) => result.status === 400)!;
    expect(winner.body.redemption).toMatchObject({
      status: "confirmed",
      code,
      credit: 80,
    });
    expect(winner.body.message).toMatch(persian);
    expect(loser.body).toMatchObject({
      reason: "discount_code_rejected",
      redemption: { status: "rejected", code, credit: 0 },
    });

    const redemptions = await client.query(
      `SELECT r.customer_id::int AS customer_id, g.amount, g.offering_scope
       FROM wallet_discountcoderedemption r
       JOIN wallet_walletgrant g ON g.id = r.grant_id
       WHERE r.discount_code_id = $1`,
      [discountId],
    );
    expect(redemptions.rows).toHaveLength(1);
    expect(redemptions.rows[0]).toMatchObject({
      amount: 80,
      offering_scope: ["thesis"],
    });
    const ledger = await client.query(
      `SELECT e.amount
       FROM wallet_walletledgerentry e
       JOIN wallet_walletgrant g ON g.id = e.grant_id
       JOIN wallet_discountcoderedemption r ON r.grant_id = g.id
       WHERE r.discount_code_id = $1`,
      [discountId],
    );
    expect(ledger.rows).toEqual([{ amount: 80 }]);

    const winnerId = redemptions.rows[0].customer_id as number;
    const winnerSender =
      winner === intakeResult ? intakeSender : walletSender;
    const loserSender = winner === intakeResult ? walletSender : intakeSender;
    const winnerWallet = await sendUpdate(
      winnerSender,
      { kind: "message", text: "/wallet" },
      `wallet-after-${winnerSender}`,
    );
    expect(winnerWallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 80, allocated: 0 },
    });
    const loserWallet = await sendUpdate(
      loserSender,
      { kind: "message", text: "/wallet" },
      `wallet-after-${loserSender}`,
    );
    expect(loserWallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 0, allocated: 0 },
    });
    const storedWinner = await client.query(
      `SELECT id::int AS id FROM access_customer WHERE telegram_id = $1`,
      [winnerSender],
    );
    expect(storedWinner.rows[0].id).toBe(winnerId);
  } finally {
    await client.end();
    await control("/__control/restart-server", "POST");
  }
}, 60_000);
