import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Intake actions require private chat and fresh membership while another Customer cannot read, answer or discard", async () => {
  const state = readHarnessState();
  const senderA = "940404";
  const senderB = "940405";
  const displayA = "مشتری 940404";
  const displayB = "مشتری 940405";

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
    senderId: string,
    displayName: string,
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
        display_name: displayName,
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
      memberships: {
        [senderA]: { status: "member" },
        [senderB]: { status: "member" },
      },
    });
    await sendUpdate(senderA, displayA, { kind: "message", text: "/start" }, "start-940404");
    await sendUpdate(senderB, displayB, { kind: "message", text: "/start" }, "start-940405");

    const started = await sendUpdate(
      senderA,
      displayA,
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940404",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const answered = await sendUpdate(
      senderA,
      displayA,
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "دانشگاه اصفهان",
      },
      "answer-university-940404",
    );
    expect(answered.status).toBe(200);

    const callsBeforeGroup = (await control("GET")).calls.length;
    const groupDenied = await sendUpdate(
      senderA,
      displayA,
      { chat_type: "group", text: `intake:resume:${reference}` },
      "group-resume-940404",
    );
    expect(groupDenied.status).toBe(403);
    expect(groupDenied.body).toMatchObject({
      reason: "private_chat_required",
      action: "continue_in_private_chat",
    });
    expect(JSON.stringify(groupDenied.body)).not.toContain("دانشگاه اصفهان");
    expect((await control("GET")).calls.length).toBe(callsBeforeGroup);

    await control("PUT", {
      memberships: {
        [senderA]: { status: "left" },
        [senderB]: { status: "member" },
      },
    });
    const callsBeforeDenied = (await control("GET")).calls.length;
    const membershipDenied = await sendUpdate(
      senderA,
      displayA,
      { text: `intake:resume:${reference}` },
      "membership-resume-940404",
    );
    expect(membershipDenied.status).toBe(403);
    expect(membershipDenied.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    expect(JSON.stringify(membershipDenied.body)).not.toContain(
      "دانشگاه اصفهان",
    );
    const callsAfterDenied = await control("GET");
    expect(callsAfterDenied.calls.length).toBe(callsBeforeDenied + 1);
    expect(callsAfterDenied.calls.at(-1)).toEqual({
      chatId: state.publicChannelId,
      userId: senderA,
    });

    await control("PUT", {
      memberships: {
        [senderA]: { status: "member" },
        [senderB]: { status: "member" },
      },
    });

    const foreignResume = await sendUpdate(
      senderB,
      displayB,
      { text: `intake:resume:${reference}` },
      "foreign-resume-940405",
    );
    const unknownResume = await sendUpdate(
      senderB,
      displayB,
      { text: "intake:resume:opaque-unknown-940405" },
      "unknown-resume-940405",
    );
    expect(foreignResume.status).toBe(404);
    expect(unknownResume.status).toBe(404);
    expect(foreignResume.body).toEqual(unknownResume.body);
    expect(foreignResume.body).toMatchObject({
      reason: "draft_not_found",
      action: "return_to_main_menu",
    });

    const foreignAnswer = await sendUpdate(
      senderB,
      displayB,
      {
        text: `intake:answer:${reference}:degree:2:phd`,
      },
      "foreign-answer-940405",
    );
    const foreignDiscard = await sendUpdate(
      senderB,
      displayB,
      { text: `intake:discard:${reference}:2` },
      "foreign-discard-940405",
    );
    for (const denied of [foreignAnswer, foreignDiscard]) {
      expect(denied.status).toBe(404);
      expect(denied.body).toEqual(unknownResume.body);
    }
    for (const hidden of [reference, "دانشگاه اصفهان", "degree", "phd"]) {
      expect(JSON.stringify(foreignAnswer.body)).not.toContain(hidden);
      expect(JSON.stringify(foreignDiscard.body)).not.toContain(hidden);
    }

    const stored = await client.query(
      `SELECT d.current_step, d.version, d.status, a.value
       FROM orders_intakedraft d
       LEFT JOIN orders_intakeanswer a
         ON a.draft_id = d.id AND a.field = 'university'
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      {
        current_step: "degree",
        version: 2,
        status: "active",
        value: "دانشگاه اصفهان",
      },
    ]);
  } finally {
    await client.end();
  }
});
