import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis editing requires an available thesis reference before accepting a comments file alone", async () => {
  const state = readHarnessState();
  const senderId = "940421";
  const displayName = "مشتری 940421";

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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940421");

    const started = await sendUpdate(
      { text: "intake:start:thesis_editing" },
      "start-thesis-editing-940421",
    );
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      draft: {
        offering: "thesis_editing",
        step: "thesis",
        version: 1,
        answers: {},
      },
      question: {
        step: "thesis",
        kind: "file",
        prompt: "فایل پایان‌نامه خود را بارگذاری کنید",
      },
    });
    const reference = started.body.draft.reference as string;
    const owner = await client.query(
      `SELECT order_id::int AS order_id FROM orders_intakedraft WHERE reference = $1`,
      [reference],
    );
    const orderId = owner.rows[0].order_id as number;

    const prepare = async (ref: string, purpose: string, available = true) => {
      await client.query(
        `INSERT INTO orders_filereference (order_id, reference, purpose, available)
         VALUES ($1, $2, $3, $4)`,
        [orderId, ref, purpose, available],
      );
    };
    await prepare(`thesis-wrong-purpose-${reference}`, "proposal");
    await prepare(`thesis-valid-${reference}`, "thesis");
    await prepare(`comments-file-${reference}`, "comments");

    const wrongPurpose = await sendUpdate(
      {
        text: `intake:answer:${reference}:thesis:1`,
        file_reference: `thesis-wrong-purpose-${reference}`,
      },
      "wrong-purpose-thesis-940421",
    );
    expect(wrongPurpose.status).toBe(400);
    expect(wrongPurpose.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "thesis", version: 1, answers: {} },
      question: { step: "thesis" },
    });

    const accepted = await sendUpdate(
      {
        text: `intake:answer:${reference}:thesis:1`,
        file_reference: `thesis-valid-${reference}`,
      },
      "accept-thesis-940421",
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      draft: {
        reference,
        offering: "thesis_editing",
        step: "comments",
        version: 2,
        answers: { thesis: `thesis-valid-${reference}` },
      },
      question: {
        step: "comments",
        kind: "comments",
        prompt: "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
      },
    });

    const comments = await sendUpdate(
      {
        text: `intake:answer:${reference}:comments:2`,
        file_reference: `comments-file-${reference}`,
      },
      "comments-file-thesis-940421",
    );
    expect(comments.status).toBe(200);
    expect(comments.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis_editing",
        step: "instructions",
        version: 3,
        answers: {
          thesis: `thesis-valid-${reference}`,
          comments_file: `comments-file-${reference}`,
        },
      },
    });
    const instructionsSkipped = await sendUpdate(
      { text: `intake:answer:${reference}:instructions:3` },
      "instructions-thesis-940421",
    );
    expect(instructionsSkipped.status).toBe(200);
    expect(instructionsSkipped.body.draft.step).toBe("discount_code");
    const completed = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:4` },
      "discount-thesis-940421",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "thesis_editing",
        step: "completed",
        version: 5,
        answers: {
          thesis: `thesis-valid-${reference}`,
          comments_file: `comments-file-${reference}`,
        },
      },
    });
  } finally {
    await client.end();
  }
});
