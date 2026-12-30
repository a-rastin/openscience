import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Rejected codes allow retry or skip without losing instructions and uncertain or confirmed redemptions never redeem twice", async () => {
  const state = readHarnessState();
  const retrySender = "940831";
  const skipSender = "940832";
  const uncertainSender = "940833";
  const confirmedSender = "940834";
  const instructions = "توضیحات تکمیلی که نباید از دست برود.";
  const rejectionMessage = "کد تخفیف منقضی شده است.";
  const confirmedMessage = "شصت استار به کیف پول اضافه شد.";
  const uncertainConfirmedMessage = "چهل استار به کیف پول اضافه شد.";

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
    senderId: string,
    body: Record<string, unknown>,
    retryKey: string,
    updateId?: number,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
        ...(updateId === undefined ? {} : { "X-Telegram-Update-Id": String(updateId) }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return {
      status: response.status,
      body: await response.json(),
      updateStatus: response.headers.get("X-Telegram-Update-Status"),
    };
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

  const reachDiscountCode = async (senderId: string) => {
    await sendUpdate(
      senderId,
      { kind: "message", text: "/start" },
      `start-${senderId}`,
    );
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:research_proposal" },
      `start-research-${senderId}`,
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
    const others = await answer(
      senderId,
      reference,
      "other_researchers",
      5,
      null,
      `others-${senderId}`,
    );
    expect(others.status).toBe(200);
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
      draft: {
        reference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
    });
    return reference;
  };

  const walletCallsFor = (wallet: { calls: Array<Record<string, unknown>> }, senderId: string) =>
    wallet.calls.filter((call) => call.telegram_id === senderId);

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
      memberships: {
        [retrySender]: { status: "member" },
        [skipSender]: { status: "member" },
        [uncertainSender]: { status: "member" },
        [confirmedSender]: { status: "member" },
      },
    });
    await control("/__control/wallet", "PUT", {
      codes: {
        BAD: { status: "rejected", message: rejectionMessage },
        GOOD: {
          status: "confirmed",
          credit: 60,
          message: confirmedMessage,
        },
        FLAKY: {
          responses: [
            { status: "uncertain", message: "وضعیت نامشخص است." },
            {
              status: "confirmed",
              credit: 40,
              message: uncertainConfirmedMessage,
            },
          ],
        },
      },
    });

    const retryReference = await reachDiscountCode(retrySender);
    const rejected = await sendUpdate(
      retrySender,
      { kind: "message", text: "BAD" },
      "rejected-940831",
    );
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({
      reason: "discount_code_rejected",
      action: "resume_intake",
      draft: {
        reference: retryReference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
      question: { step: "discount_code" },
      redemption: {
        status: "rejected",
        code: "BAD",
        message: rejectionMessage,
      },
    });
    const retried = await sendUpdate(
      retrySender,
      { kind: "message", text: "GOOD" },
      "retry-good-940831",
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining(confirmedMessage),
      draft: {
        reference: retryReference,
        step: "completed",
        version: 8,
        answers: { instructions, discount_code: "GOOD" },
      },
      redemption: {
        status: "confirmed",
        code: "GOOD",
        credit: 60,
        message: confirmedMessage,
      },
    });

    const skipReference = await reachDiscountCode(skipSender);
    const skipRejected = await sendUpdate(
      skipSender,
      { kind: "message", text: "BAD" },
      "rejected-940832",
    );
    expect(skipRejected.status).toBe(400);
    expect(skipRejected.body).toMatchObject({
      reason: "discount_code_rejected",
      draft: {
        reference: skipReference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
    });
    const skipped = await answer(
      skipSender,
      skipReference,
      "discount_code",
      7,
      null,
      "skip-discount-940832",
    );
    expect(skipped.status).toBe(200);
    expect(skipped.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference: skipReference,
        step: "completed",
        version: 8,
        answers: { instructions, discount_code: "" },
      },
    });

    const uncertainReference = await reachDiscountCode(uncertainSender);
    const uncertainRequest = {
      kind: "message",
      text: "FLAKY",
    } as const;
    const uncertain = await sendUpdate(
      uncertainSender,
      uncertainRequest,
      "uncertain-940833",
      94083301,
    );
    expect(uncertain.status).toBe(409);
    expect(uncertain.updateStatus).toBe("completed");
    expect(uncertain.body).toMatchObject({
      reason: "discount_redemption_uncertain",
      action: "resume_intake",
      draft: {
        reference: uncertainReference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
    });
    expect(JSON.stringify(uncertain.body)).not.toContain(
      uncertainConfirmedMessage,
    );
    const retriedUncertain = await sendUpdate(
      uncertainSender,
      uncertainRequest,
      "retry-uncertain-940833",
      94083302,
    );
    expect(retriedUncertain.status).toBe(200);
    expect(retriedUncertain.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining(uncertainConfirmedMessage),
      draft: {
        reference: uncertainReference,
        step: "completed",
        version: 8,
        answers: { instructions, discount_code: "FLAKY" },
      },
      redemption: {
        status: "confirmed",
        code: "FLAKY",
        credit: 40,
        message: uncertainConfirmedMessage,
      },
    });

    const confirmedReference = await reachDiscountCode(confirmedSender);
    const confirmedRequest = {
      kind: "message",
      text: "GOOD",
    } as const;
    const confirmed = await sendUpdate(
      confirmedSender,
      confirmedRequest,
      "confirmed-940834",
    );
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference: confirmedReference,
        step: "completed",
        version: 8,
      },
      redemption: {
        status: "confirmed",
        code: "GOOD",
        credit: 60,
        message: confirmedMessage,
      },
    });
    const replay = await sendUpdate(
      confirmedSender,
      confirmedRequest,
      "confirmed-940834",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(confirmed.body);

    await client.query(
      `UPDATE orders_intakedraft
       SET status = 'active', current_step = 'discount_code', version = 7
       WHERE reference = $1`,
      [confirmedReference],
    );
    await client.query(
      `UPDATE orders_order
       SET intake_completed = false
       WHERE reference = $1`,
      [confirmedReference],
    );
    const resumed = await sendUpdate(
      confirmedSender,
      { text: `intake:resume:${confirmedReference}` },
      "resume-confirmed-940834",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      view: "intake",
      draft: {
        reference: confirmedReference,
        step: "discount_code",
        version: 7,
        answers: { instructions },
      },
    });
    const resumedConfirmation = await sendUpdate(
      confirmedSender,
      { kind: "message", text: "GOOD" },
      "resumed-confirmed-940834",
    );
    expect(resumedConfirmation.status).toBe(200);
    expect(resumedConfirmation.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining(confirmedMessage),
      draft: {
        reference: confirmedReference,
        step: "completed",
        version: 8,
      },
      redemption: {
        status: "confirmed",
        code: "GOOD",
        credit: 60,
      },
    });

    const wallet = await control("/__control/wallet", "GET");
    expect(wallet.grants).toBe(3);
    expect(walletCallsFor(wallet, retrySender).map((call) => call.code)).toEqual([
      "BAD",
      "GOOD",
    ]);
    expect(walletCallsFor(wallet, skipSender).map((call) => call.code)).toEqual([
      "BAD",
    ]);
    const uncertainCalls = walletCallsFor(wallet, uncertainSender);
    expect(uncertainCalls).toHaveLength(2);
    expect(uncertainCalls.map((call) => call.code)).toEqual([
      "FLAKY",
      "FLAKY",
    ]);
    expect(uncertainCalls[0].idempotency_key).toBe(
      uncertainCalls[1].idempotency_key,
    );
    expect(uncertainCalls[0].idempotency_key).toEqual(expect.any(String));
    expect(walletCallsFor(wallet, confirmedSender)).toHaveLength(1);
  } finally {
    await client.end();
  }
});
