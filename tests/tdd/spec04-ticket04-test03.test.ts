import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Both editing offerings accept text alone, file alone or both and reject empty comments while keeping the original", async () => {
  const state = readHarnessState();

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

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  let nextSender = 940430;
  const runCase = async (
    offering: "proposal_editing" | "thesis_editing",
    mode: "text" | "file" | "both",
  ) => {
    const senderId = String(nextSender++);
    const originalStep = offering === "proposal_editing" ? "proposal" : "thesis";
    const originalPrompt =
      offering === "proposal_editing"
        ? "فایل پروپوزال خود را بارگذاری کنید"
        : "فایل پایان‌نامه خود را بارگذاری کنید";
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

    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      `start-${senderId}`,
    );
    const started = await sendUpdate(
      { text: `intake:start:${offering}` },
      `start-${offering}-${senderId}`,
    );
    expect(started.status).toBe(200);
    expect(started.body.question).toMatchObject({
      step: originalStep,
      kind: "file",
      prompt: originalPrompt,
    });
    const reference = started.body.draft.reference as string;

    const owner = await client.query(
      `SELECT order_id::int AS order_id FROM orders_intakedraft WHERE reference = $1`,
      [reference],
    );
    const orderId = owner.rows[0].order_id as number;
    const originalRef = `original-${offering}-${senderId}`;
    const commentsRef = `comments-${offering}-${senderId}`;
    await client.query(
      `INSERT INTO orders_filereference (order_id, reference, purpose, available)
       VALUES ($1, $2, $3, true), ($1, $4, 'comments', true)`,
      [orderId, originalRef, originalStep, commentsRef],
    );

    const uploaded = await sendUpdate(
      {
        text: `intake:answer:${reference}:${originalStep}:1`,
        file_reference: originalRef,
      },
      `upload-${offering}-${senderId}`,
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({
      draft: {
        step: "comments",
        version: 2,
        answers: { [originalStep]: originalRef },
      },
      question: { step: "comments", kind: "comments" },
    });

    const empty = await sendUpdate(
      {
        text: `intake:answer:${reference}:comments:2`,
        answer: "   ",
      },
      `empty-${offering}-${senderId}`,
    );
    expect(empty.status).toBe(400);
    expect(empty.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        step: "comments",
        version: 2,
        answers: { [originalStep]: originalRef },
      },
      question: {
        step: "comments",
        kind: "comments",
        prompt: "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
      },
    });

    const commentText = `اصلاحات ${offering} ${senderId}`;
    let completed;
    if (mode === "text") {
      completed = await sendUpdate(
        { kind: "message", text: commentText },
        `comments-${mode}-${offering}-${senderId}`,
      );
    } else if (mode === "file") {
      completed = await sendUpdate(
        {
          text: `intake:answer:${reference}:comments:2`,
          file_reference: commentsRef,
        },
        `comments-${mode}-${offering}-${senderId}`,
      );
    } else {
      completed = await sendUpdate(
        {
          kind: "message",
          text: commentText,
          file_reference: commentsRef,
        },
        `comments-${mode}-${offering}-${senderId}`,
      );
    }
    expect(completed.status).toBe(200);
    const expectedAnswers: Record<string, string> = {
      [originalStep]: originalRef,
    };
    if (mode === "text" || mode === "both") {
      expectedAnswers.comments = commentText;
    }
    if (mode === "file" || mode === "both") {
      expectedAnswers.comments_file = commentsRef;
    }
    expect(completed.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering,
        step: "instructions",
        version: 3,
        answers: expectedAnswers,
      },
    });
    const instructionsSkipped = await sendUpdate(
      { text: `intake:answer:${reference}:instructions:3` },
      `instructions-${offering}-${mode}-${senderId}`,
    );
    expect(instructionsSkipped.status).toBe(200);
    const finished = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:4` },
      `discount-${offering}-${mode}-${senderId}`,
    );
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering,
        step: "completed",
        version: 5,
        answers: expectedAnswers,
      },
    });
  };

  try {
    for (const offering of ["proposal_editing", "thesis_editing"] as const) {
      for (const mode of ["text", "file", "both"] as const) {
        await runCase(offering, mode);
      }
    }
  } finally {
    await client.end();
  }
});
