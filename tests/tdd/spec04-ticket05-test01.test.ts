import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Paper intake completes for a thesis or research project source using only its chosen file", async () => {
  const state = readHarnessState();
  const senderId = "940501";
  const displayName = "مشتری 940501";
  const persian = /[\u0600-\u06FF]/;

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

  const orderIdFor = async (draftReference: string) => {
    const result = await client.query(
      `SELECT o.id::int AS id
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [draftReference],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0].id as number;
  };

  try {
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate({ kind: "message", text: "/start" }, "start-940501");

    const thesisStarted = await sendUpdate(
      { text: "intake:start:paper" },
      "start-paper-thesis-940501",
    );
    expect(thesisStarted.status).toBe(200);
    expect(thesisStarted.body).toMatchObject({
      view: "intake",
      draft: {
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
    expect(thesisStarted.body.message).toMatch(persian);
    const thesisReference = thesisStarted.body.draft.reference as string;
    expect(thesisStarted.body.question.options).toEqual([
      { value: "thesis", label: "پایان‌نامه" },
      { value: "research_project", label: "طرح تحقیقاتی" },
    ]);
    expect(thesisStarted.body.buttons).toContainEqual({
      text: "پایان‌نامه",
      action: `intake:answer:${thesisReference}:source_type:1:thesis`,
    });
    expect(thesisStarted.body.buttons).toContainEqual({
      text: "طرح تحقیقاتی",
      action: `intake:answer:${thesisReference}:source_type:1:research_project`,
    });

    const thesisSource = await sendUpdate(
      { text: `intake:answer:${thesisReference}:source_type:1:thesis` },
      "paper-thesis-source-type-940501",
    );
    expect(thesisSource.status).toBe(200);
    expect(thesisSource.body).toMatchObject({
      draft: {
        reference: thesisReference,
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
    const thesisOrderId = await orderIdFor(thesisReference);
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        thesisOrderId,
        "private-source-thesis-940501",
        "source",
        true,
        "/private/openscience/thesis-940501",
      ],
    );
    const thesisCompleted = await sendUpdate(
      {
        text: `intake:answer:${thesisReference}:source:2`,
        file_reference: "private-source-thesis-940501",
      },
      "paper-thesis-file-940501",
    );
    expect(thesisCompleted.status).toBe(200);
    expect(thesisCompleted.body).toMatchObject({
      view: "intake",
      draft: {
        reference: thesisReference,
        offering: "paper",
        step: "instructions",
        version: 3,
        answers: {
          source_type: "thesis",
          source: "private-source-thesis-940501",
        },
      },
    });
    const thesisInstructions = await sendUpdate(
      { text: `intake:answer:${thesisReference}:instructions:3` },
      "paper-thesis-instructions-940501",
    );
    expect(thesisInstructions.status).toBe(200);
    const thesisFinished = await sendUpdate(
      { text: `intake:answer:${thesisReference}:discount_code:4` },
      "paper-thesis-discount-940501",
    );
    expect(thesisFinished.status).toBe(200);
    expect(thesisFinished.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference: thesisReference,
        offering: "paper",
        step: "completed",
        version: 5,
        answers: {
          source_type: "thesis",
          source: "private-source-thesis-940501",
        },
      },
    });

    const researchStarted = await sendUpdate(
      { text: "intake:start:paper" },
      "start-paper-research-940501",
    );
    expect(researchStarted.status).toBe(200);
    const researchReference = researchStarted.body.draft.reference as string;
    expect(researchReference).not.toBe(thesisReference);
    const researchSource = await sendUpdate(
      {
        text: `intake:answer:${researchReference}:source_type:1:research_project`,
      },
      "paper-research-source-type-940501",
    );
    expect(researchSource.status).toBe(200);
    expect(researchSource.body).toMatchObject({
      draft: {
        reference: researchReference,
        step: "source",
        version: 2,
        answers: { source_type: "research_project" },
      },
      question: {
        step: "source",
        kind: "file",
        prompt: "فایل طرح تحقیقاتی خود را بارگذاری کنید",
      },
    });
    const researchOrderId = await orderIdFor(researchReference);
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        researchOrderId,
        "private-source-research-940501",
        "source",
        true,
        "/private/openscience/research-940501",
      ],
    );
    const researchCompleted = await sendUpdate(
      {
        text: `intake:answer:${researchReference}:source:2`,
        file_reference: "private-source-research-940501",
      },
      "paper-research-file-940501",
    );
    expect(researchCompleted.status).toBe(200);
    expect(researchCompleted.body).toMatchObject({
      view: "intake",
      draft: {
        reference: researchReference,
        offering: "paper",
        step: "instructions",
        version: 3,
        answers: {
          source_type: "research_project",
          source: "private-source-research-940501",
        },
      },
    });
    const researchInstructions = await sendUpdate(
      { text: `intake:answer:${researchReference}:instructions:3` },
      "paper-research-instructions-940501",
    );
    expect(researchInstructions.status).toBe(200);
    const researchFinished = await sendUpdate(
      { text: `intake:answer:${researchReference}:discount_code:4` },
      "paper-research-discount-940501",
    );
    expect(researchFinished.status).toBe(200);
    expect(researchFinished.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference: researchReference,
        offering: "paper",
        step: "completed",
        version: 5,
        answers: {
          source_type: "research_project",
          source: "private-source-research-940501",
        },
      },
    });

    const stored = await client.query(
      `SELECT d.reference, d.status, d.current_step,
              o.offering,
              a.field, a.value
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       JOIN orders_intakeanswer a ON a.draft_id = d.id
       WHERE d.reference = ANY($1::text[])
       ORDER BY d.reference, a.field`,
      [[thesisReference, researchReference]],
    );
    const byDraft = (reference: string) =>
      stored.rows.filter((row) => row.reference === reference);
    expect(byDraft(thesisReference).map((row) => ({
      status: row.status,
      step: row.current_step,
      offering: row.offering,
      field: row.field,
      value: row.value,
    }))).toEqual([
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "discount_code",
        value: "",
      },
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "instructions",
        value: "",
      },
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "source",
        value: "private-source-thesis-940501",
      },
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "source_type",
        value: "thesis",
      },
    ]);
    expect(byDraft(researchReference).map((row) => ({
      status: row.status,
      step: row.current_step,
      offering: row.offering,
      field: row.field,
      value: row.value,
    }))).toEqual([
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "discount_code",
        value: "",
      },
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "instructions",
        value: "",
      },
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "source",
        value: "private-source-research-940501",
      },
      {
        status: "completed",
        step: "completed",
        offering: "paper",
        field: "source_type",
        value: "research_project",
      },
    ]);
  } finally {
    await client.end();
  }
});
