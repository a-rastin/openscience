import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Intake and Wallet redemption check membership and credit the verified sender only", async () => {
  const state = readHarnessState();
  const intakeSender = "95070461";
  const walletSender = "95070462";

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
    const walletCustomer = await sendUpdate(
      walletSender,
      { kind: "message", text: "/wallet" },
      "wallet-open-95070462",
    );
    expect(walletCustomer.status).toBe(200);
    const intakeCustomer = await sendUpdate(
      intakeSender,
      { kind: "message", text: "/wallet" },
      "wallet-open-95070461",
    );
    expect(intakeCustomer.status).toBe(200);
    const ids = await client.query(
      `SELECT telegram_id::text AS telegram_id, id::int AS id
       FROM access_customer WHERE telegram_id = ANY($1::bigint[])`,
      [[intakeSender, walletSender]],
    );
    const intakeId = ids.rows.find(
      (row) => row.telegram_id === intakeSender,
    ).id as number;
    const walletId = ids.rows.find(
      (row) => row.telegram_id === walletSender,
    ).id as number;

    await client.query(
      `INSERT INTO wallet_discountcode
         (code, amount, deadline, version, created_at, updated_at)
       VALUES ('INTAKE80', 80, NULL, 1, NOW(), NOW()),
              ('WALLET40', 40, NULL, 1, NOW(), NOW())`,
    );

    const started = await sendUpdate(
      intakeSender,
      { text: "intake:start:research_proposal" },
      "start-95070461",
    );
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
    await answer(intakeSender, reference, "instructions", 6, null);

    const prompt = await sendUpdate(
      walletSender,
      { text: "wallet:redeem" },
      "prompt-95070462",
    );
    expect(prompt.status).toBe(200);

    await control("/__control", "PUT", {
      memberships: {
        [intakeSender]: { status: "left" },
        [walletSender]: { status: "left" },
      },
    });
    const deniedIntake = await sendUpdate(
      intakeSender,
      { kind: "message", text: "INTAKE80" },
      "denied-intake-95070461",
    );
    expect(deniedIntake.status).toBe(403);
    expect(deniedIntake.body).toMatchObject({
      reason: "channel_membership_required",
    });
    const deniedWallet = await sendUpdate(
      walletSender,
      { kind: "message", text: "WALLET40" },
      "denied-wallet-95070462",
    );
    expect(deniedWallet.status).toBe(403);
    expect(deniedWallet.body).toMatchObject({
      reason: "channel_membership_required",
    });
    const redemptionsDenied = await client.query(
      `SELECT count(*)::int AS count
       FROM wallet_discountcoderedemption r
       JOIN wallet_discountcode d ON d.id = r.discount_code_id
       WHERE d.code IN ('INTAKE80', 'WALLET40')`,
    );
    expect(redemptionsDenied.rows[0].count).toBe(0);

    await control("/__control", "PUT", {
      memberships: {
        [intakeSender]: { status: "member" },
        [walletSender]: { status: "member" },
      },
    });
    const intakeRedeemed = await sendUpdate(
      intakeSender,
      {
        kind: "message",
        text: "INTAKE80",
        telegram_id: walletSender,
        customer_id: walletId,
      },
      "intake-redeem-95070461",
    );
    expect(intakeRedeemed.status).toBe(200);
    expect(intakeRedeemed.body).toMatchObject({
      view: "intake_completed",
      redemption: { status: "confirmed", code: "INTAKE80", credit: 80 },
    });

    const walletRedeemed = await sendUpdate(
      walletSender,
      {
        kind: "message",
        text: "WALLET40",
        telegram_id: intakeSender,
        customer_id: intakeId,
      },
      "wallet-redeem-95070462",
    );
    expect(walletRedeemed.status).toBe(200);
    expect(walletRedeemed.body).toMatchObject({
      view: "wallet",
      balance: { available: 40, allocated: 0 },
      redemption: { status: "confirmed", code: "WALLET40", credit: 40 },
    });

    const credited = await client.query(
      `SELECT c.telegram_id::text AS telegram_id, g.amount
       FROM wallet_walletgrant g
       JOIN access_customer c ON c.id = g.customer_id
       WHERE c.telegram_id = ANY($1::bigint[])
       ORDER BY g.amount`,
      [[intakeSender, walletSender]],
    );
    expect(credited.rows).toEqual([
      { telegram_id: walletSender, amount: 40 },
      { telegram_id: intakeSender, amount: 80 },
    ]);
  } finally {
    await client.end();
    await control("/__control/restart-server", "POST");
  }
}, 60_000);
