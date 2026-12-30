import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Unsupported paper source choice, plain text and missing upload leave the source step incomplete", async () => {
  const state = readHarnessState();
  const senderId = "940502";
  const displayName = "مشتری 940502";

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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940502");

    const started = await sendUpdate(
      { text: "intake:start:paper" },
      "start-paper-940502",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    const unsupportedChoice = await sendUpdate(
      {
        text: `intake:answer:${reference}:source_type:1:book`,
      },
      "paper-unsupported-source-type-940502",
    );
    expect(unsupportedChoice.status).toBe(400);
    expect(unsupportedChoice.body).toMatchObject({
      view: "intake",
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        offering: "paper",
        step: "source_type",
        version: 1,
        answers: {},
      },
      question: {
        step: "source_type",
        kind: "choice",
        prompt: "منبع مقاله خود را انتخاب کنید",
      },
    });
    expect(
      (unsupportedChoice.body.question.options as Array<{ value: string }>).map(
        (option) => option.value,
      ),
    ).toEqual(["thesis", "research_project"]);

    const chosen = await sendUpdate(
      { text: `intake:answer:${reference}:source_type:1:thesis` },
      "paper-choose-thesis-940502",
    );
    expect(chosen.status).toBe(200);
    expect(chosen.body.draft).toMatchObject({
      step: "source",
      version: 2,
      answers: { source_type: "thesis" },
    });

    const plainText = await sendUpdate(
      { kind: "message", text: "این یک فایل نیست" },
      "paper-plain-text-940502",
    );
    expect(plainText.status).toBe(400);
    expect(plainText.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        offering: "paper",
        step: "source",
        version: 2,
        answers: { source_type: "thesis" },
      },
      question: {
        step: "source",
        kind: "file",
        prompt: "فایل پایان‌نامه خود را بارگذاری کنید",
      },
    });

    const missingUpload = await sendUpdate(
      { text: `intake:answer:${reference}:source:2` },
      "paper-missing-upload-940502",
    );
    expect(missingUpload.status).toBe(400);
    expect(missingUpload.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        offering: "paper",
        step: "source",
        version: 2,
        answers: { source_type: "thesis" },
      },
      question: {
        step: "source",
        kind: "file",
        prompt: "فایل پایان‌نامه خود را بارگذاری کنید",
      },
    });

    const emptyUpload = await sendUpdate(
      {
        text: `intake:answer:${reference}:source:2`,
        file_reference: "   ",
      },
      "paper-empty-upload-940502",
    );
    expect(emptyUpload.status).toBe(400);
    expect(emptyUpload.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        offering: "paper",
        step: "source",
        version: 2,
        answers: { source_type: "thesis" },
      },
    });

    const stored = await client.query(
      `SELECT d.current_step, d.version, d.status,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'source_type') AS source_type
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      {
        current_step: "source",
        version: 2,
        status: "active",
        answers: 1,
        source_type: "thesis",
      },
    ]);
  } finally {
    await client.end();
  }
});
