import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wrong step and stale version return the current step while retry replay advances once and conflicts on changed input", async () => {
  const state = readHarnessState();
  const senderId = "940403";
  const displayName = "مشتری 940403";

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
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate({ kind: "message", text: "/start" }, "start-940403");
    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940403",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    const universityRequest = {
      text: `intake:answer:${reference}:university:1`,
      answer: "دانشگاه شیراز",
    };
    const universityKey = "answer-university-940403";
    const first = await sendUpdate(universityRequest, universityKey);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      draft: { step: "degree", version: 2 },
    });

    const replayed = await sendUpdate(universityRequest, universityKey);
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual(first.body);

    const counts = await client.query(
      `SELECT d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'university'
                 AND a.value #>> '{}' = 'دانشگاه شیراز') AS matching
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(counts.rows).toEqual([
      { version: 2, answers: 1, matching: 1 },
    ]);

    const conflicting = await sendUpdate(
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "دانشگاه آزاد",
      },
      universityKey,
    );
    expect(conflicting.status).toBe(409);
    expect(conflicting.body).toMatchObject({
      reason: "retry_key_conflict",
      action: "use_new_retry_key",
    });

    const wrongStep = await sendUpdate(
      {
        text: `intake:answer:${reference}:university:2`,
        answer: "دانشگاه گیلان",
      },
      "answer-wrong-step-940403",
    );
    expect(wrongStep.status).toBe(409);
    expect(wrongStep.body).toMatchObject({
      reason: "intake_step_mismatch",
      action: "resume_intake",
      draft: {
        reference,
        step: "degree",
        version: 2,
        answers: { university: "دانشگاه شیراز" },
      },
      question: {
        step: "degree",
        prompt: "مقطع تحصیلی خود را انتخاب کنید",
      },
    });

    const staleVersion = await sendUpdate(
      {
        text: `intake:answer:${reference}:degree:1:phd`,
      },
      "answer-stale-940403",
    );
    expect(staleVersion.status).toBe(409);
    expect(staleVersion.body).toMatchObject({
      reason: "intake_version_conflict",
      action: "resume_intake",
      draft: {
        reference,
        step: "degree",
        version: 2,
        answers: { university: "دانشگاه شیراز" },
      },
      question: { step: "degree" },
    });

    const stored = await client.query(
      `SELECT d.current_step, d.version, a.value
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
        value: "دانشگاه شیراز",
      },
    ]);
  } finally {
    await client.end();
  }
});
