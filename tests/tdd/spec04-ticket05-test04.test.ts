import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Restart keeps the chosen paper source type and private reference while replies omit the private storage path", async () => {
  const state = readHarnessState();
  const senderId = "940504";
  const displayName = "مشتری 940504";
  const storagePath = "/private/openscience/secret-source-940504";

  const control = async (
    url: string,
    method: string,
    body?: unknown,
  ) => {
    const response = await fetch(url, {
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

  const restart = async () => {
    await control(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      "POST",
    );
    await control(`${state.telegramApiBaseUrl}/__control/queue`, "PUT", {
      clear: true,
    });
  };

  const responses: unknown[] = [];

  try {
    await control(`${state.telegramApiBaseUrl}/__control`, "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    responses.push(
      await sendUpdate({ kind: "message", text: "/start" }, "start-940504"),
    );

    const started = await sendUpdate(
      { text: "intake:start:paper" },
      "start-paper-940504",
    );
    responses.push(started);
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    const chosen = await sendUpdate(
      { text: `intake:answer:${reference}:source_type:1:research_project` },
      "paper-choose-research-940504",
    );
    responses.push(chosen);
    expect(chosen.status).toBe(200);
    expect(chosen.body).toMatchObject({
      draft: {
        reference,
        offering: "paper",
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

    await restart();

    const resumed = await sendUpdate(
      { text: `intake:resume:${reference}` },
      "resume-paper-940504",
    );
    responses.push(resumed);
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      draft: {
        reference,
        offering: "paper",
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

    const owner = await client.query(
      `SELECT d.order_id::int AS order_id
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    const orderId = owner.rows[0].order_id as number;
    const sourceReference = `private-source-research-940504`;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderId, sourceReference, "source", true, storagePath],
    );

    const completed = await sendUpdate(
      {
        text: `intake:answer:${reference}:source:2`,
        file_reference: sourceReference,
      },
      "paper-source-file-940504",
    );
    responses.push(completed);
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "paper",
        step: "instructions",
        version: 3,
        answers: {
          source_type: "research_project",
          source: sourceReference,
        },
      },
    });
    const instructionsSkipped = await sendUpdate(
      { text: `intake:answer:${reference}:instructions:3` },
      "paper-instructions-940504",
    );
    responses.push(instructionsSkipped);
    expect(instructionsSkipped.status).toBe(200);
    const finished = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:4` },
      "paper-discount-940504",
    );
    responses.push(finished);
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "paper",
        step: "completed",
        version: 5,
        answers: {
          source_type: "research_project",
          source: sourceReference,
        },
      },
    });

    for (const response of responses) {
      const text = JSON.stringify(response);
      expect(text).not.toContain(storagePath);
      expect(text).not.toContain("/private/openscience");
      expect(text).not.toContain("storage_path");
    }

    await restart();

    const stored = await client.query(
      `SELECT o.reference, o.offering, o.state, d.status, d.current_step,
              a_source.value #>> '{}' AS source,
              a_type.value #>> '{}' AS source_type
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       LEFT JOIN orders_intakeanswer a_source
         ON a_source.draft_id = d.id AND a_source.field = 'source'
       LEFT JOIN orders_intakeanswer a_type
         ON a_type.draft_id = d.id AND a_type.field = 'source_type'
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      {
        reference,
        offering: "paper",
        state: "awaiting_selection",
        status: "completed",
        current_step: "completed",
        source: sourceReference,
        source_type: "research_project",
      },
    ]);
  } finally {
    await client.end();
  }
}, 15000);
