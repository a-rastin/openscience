import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Unknown, expired and already redeemed Discount Codes are rejected without credit while intake keeps earlier answers for correction or skip", async () => {
  const state = readHarnessState();
  const firstSender = "95070411";
  const skipSender = "95070412";
  const walletSender = "95070413";
  const persian = /[\u0600-\u06FF]/;
  const firstInstructions = "توضیحات اول که باید حفظ شود.";
  const skipInstructions = "توضیحات دوم که نباید از دست برود.";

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
    retryKey: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}`,
    };
    if (value !== null) body.answer = value;
    return sendUpdate(senderId, body, retryKey);
  };

  const reachDiscountCode = async (senderId: string, instructions: string) => {
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:research_proposal" },
      `start-${senderId}`,
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["title", 2, "عنوان طرح"],
      ["study_type", 3, "review"],
      ["main_researcher", 4, "دکتر مریم احمدی"],
    ] as const) {
      const response = await answer(
        senderId,
        reference,
        step,
        version,
        value,
        `${step}-${senderId}`,
      );
      expect(response.status).toBe(200);
    }
    expect(
      (
        await answer(
          senderId,
          reference,
          "other_researchers",
          5,
          null,
          `others-${senderId}`,
        )
      ).status,
    ).toBe(200);
    const supplied = await answer(
      senderId,
      reference,
      "instructions",
      6,
      instructions,
      `instructions-${senderId}`,
    );
    expect(supplied.status).toBe(200);
    expect(supplied.body).toMatchObject({
      draft: { reference, step: "discount_code", version: 7 },
    });
    return reference;
  };

  const expectIntakeRejected = async (
    result: { status: number; body: Record<string, unknown> },
    reference: string,
    code: string,
    instructions: string,
  ) => {
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      reason: "discount_code_rejected",
      action: "resume_intake",
      draft: {
        reference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
      question: { step: "discount_code" },
      redemption: { status: "rejected", code, credit: 0 },
    });
    expect(
      (result.body.redemption as { message: string }).message,
    ).toMatch(persian);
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
        [firstSender]: { status: "member" },
        [skipSender]: { status: "member" },
        [walletSender]: { status: "member" },
      },
    });
    const valid = await client.query(
      `INSERT INTO wallet_discountcode
         (code, amount, deadline, version, created_at, updated_at)
       VALUES ('ALREADY80', 80, NULL, 1, NOW(), NOW())
       RETURNING id::int AS id`,
    );
    const expired = await client.query(
      `INSERT INTO wallet_discountcode
         (code, amount, deadline, version, created_at, updated_at)
       VALUES ('EXPIRED80', 80, NOW() - interval '1 day', 1, NOW(), NOW())
       RETURNING id::int AS id`,
    );

    const firstReference = await reachDiscountCode(
      firstSender,
      firstInstructions,
    );
    for (const code of ["MISSING", "EXPIRED80"]) {
      const rejected = await sendUpdate(
        firstSender,
        { kind: "message", text: code },
        `reject-${code}-${firstSender}`,
      );
      await expectIntakeRejected(
        rejected,
        firstReference,
        code,
        firstInstructions,
      );
    }
    const redeemed = await sendUpdate(
      firstSender,
      { kind: "message", text: "ALREADY80" },
      `accept-${firstSender}`,
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({
      view: "intake_completed",
      redemption: {
        status: "confirmed",
        code: "ALREADY80",
        credit: 80,
      },
    });

    const skipReference = await reachDiscountCode(
      skipSender,
      skipInstructions,
    );
    const alreadyRedeemed = await sendUpdate(
      skipSender,
      { kind: "message", text: "ALREADY80" },
      `already-${skipSender}`,
    );
    await expectIntakeRejected(
      alreadyRedeemed,
      skipReference,
      "ALREADY80",
      skipInstructions,
    );
    const skipped = await answer(
      skipSender,
      skipReference,
      "discount_code",
      7,
      null,
      `skip-${skipSender}`,
    );
    expect(skipped.status).toBe(200);
    expect(skipped.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference: skipReference,
        step: "completed",
        version: 8,
        answers: {
          instructions: skipInstructions,
          discount_code: "",
        },
      },
    });

    const wallet = await sendUpdate(
      walletSender,
      { kind: "message", text: "/wallet" },
      `wallet-${walletSender}`,
    );
    expect(wallet.body.buttons).toContainEqual(
      expect.objectContaining({ action: "wallet:redeem" }),
    );
    expect(
      (
        await sendUpdate(
          walletSender,
          { text: "wallet:redeem" },
          `redeem-${walletSender}`,
        )
      ).status,
    ).toBe(200);
    for (const code of ["EXPIRED80", "MISSING", "ALREADY80"]) {
      const rejected = await sendUpdate(
        walletSender,
        { kind: "message", text: code },
        `wallet-reject-${code}-${walletSender}`,
      );
      expect(rejected.status).toBe(400);
      expect(rejected.body).toMatchObject({
        reason: "discount_code_rejected",
        redemption: { status: "rejected", code, credit: 0 },
      });
      expect(rejected.body.message).toMatch(persian);
    }
    const walletBalance = await sendUpdate(
      walletSender,
      { kind: "message", text: "/wallet" },
      `wallet-balance-${walletSender}`,
    );
    expect(walletBalance.body).toMatchObject({
      view: "wallet",
      balance: { available: 0, allocated: 0 },
    });

    const grants = await client.query(
      `SELECT g.customer_id::int AS customer_id, g.amount
       FROM wallet_walletgrant g
       JOIN wallet_discountcoderedemption r ON r.grant_id = g.id
       JOIN wallet_discountcode d ON d.id = r.discount_code_id
       WHERE d.code IN ('ALREADY80', 'EXPIRED80')
       ORDER BY g.id`,
    );
    expect(grants.rows).toHaveLength(1);
    expect(grants.rows[0].amount).toBe(80);
    const redemptionCounts = await client.query(
      `SELECT discount_code_id::int AS discount_code_id, count(*)::int AS count
       FROM wallet_discountcoderedemption
       WHERE discount_code_id = ANY($1::int[])
       GROUP BY discount_code_id ORDER BY discount_code_id`,
      [[valid.rows[0].id, expired.rows[0].id]],
    );
    expect(redemptionCounts.rows).toEqual([
      { discount_code_id: valid.rows[0].id, count: 1 },
    ]);
    expect(
      redemptionCounts.rows.some(
        (row) => row.discount_code_id === expired.rows[0].id,
      ),
    ).toBe(false);
  } finally {
    await client.end();
    await control("/__control/restart-server", "POST");
  }
}, 60_000);
