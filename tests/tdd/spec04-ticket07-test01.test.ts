import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Synthetic Data terms appear only after two negative evidence answers and refusal, silence or restart keep pricing blocked", async () => {
  const state = readHarnessState();
  const senderId = "940671";
  const termsText =
    "شرایط داده‌های سنتتیک: داده‌های مطالعه شبیه‌سازی می‌شوند و مدیر آن‌ها را برچسب‌گذاری می‌کند.";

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
        display_name: "مشتری 940671",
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

  const answer = async (
    reference: string,
    step: string,
    version: number,
    value: string | null,
    retryKey: string,
    fileReference?: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}${
        value === null ? "" : `:${value}`
      }`,
    };
    if (value !== null) body.answer = value;
    if (fileReference !== undefined) body.file_reference = fileReference;
    return sendUpdate(body, retryKey);
  };

  try {
    await client.query(
      `UPDATE access_configuration
       SET synthetic_data_terms = $1, synthetic_data_terms_version = 1
       WHERE id = 1`,
      [termsText],
    );
    await control("/__control", "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      "start-940671",
    );
    const started = await sendUpdate(
      { text: "intake:start:thesis" },
      "start-thesis-940671",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const order = await client.query(
      "SELECT id::int AS id FROM orders_order WHERE reference = $1",
      [reference],
    );
    const proposalReference = "private-proposal-940671";
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, 'proposal', true, '/private/secret-940671')`,
      [order.rows[0].id, proposalReference],
    );

    for (const [step, version, value, retryKey] of [
      ["university", 1, "دانشگاه تهران", "answer-university-940671"],
      ["degree", 2, "masters", "answer-degree-940671"],
      ["major", 3, "پزشکی", "answer-major-940671"],
    ] as const) {
      const response = await answer(
        reference,
        step,
        version,
        value,
        retryKey,
      );
      expect(response.status).toBe(200);
      expect(response.body.message).not.toContain(termsText);
    }
    const proposal = await answer(
      reference,
      "proposal",
      4,
      null,
      "answer-proposal-940671",
      proposalReference,
    );
    expect(proposal.status).toBe(200);
    expect(proposal.body.message).not.toContain(termsText);

    const findingsNo = await answer(
      reference,
      "findings",
      5,
      "no",
      "answer-findings-940671",
    );
    expect(findingsNo.status).toBe(200);
    expect(findingsNo.body.draft.step).toBe("data");
    expect(findingsNo.body.message).not.toContain(termsText);

    const dataNo = await answer(
      reference,
      "data",
      6,
      "no",
      "answer-data-940671",
    );
    expect(dataNo.status).toBe(200);
    expect(dataNo.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis",
        step: "consent",
        version: 7,
        answers: { findings: "no", data: "no" },
      },
      question: {
        step: "consent",
        prompt: "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
        terms_version: 1,
      },
    });
    expect(dataNo.body.message).toContain(termsText);
    expect(dataNo.body.message).toContain("داده‌های سنتتیک");

    const refusal = await sendUpdate(
      {
        text: `intake:answer:${reference}:consent:7`,
        answer: "no",
      },
      "refuse-consent-940671",
    );
    expect(refusal.status).toBe(400);
    expect(refusal.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "consent", version: 7 },
    });

    const silentPrice = await sendUpdate(
      { text: `price_offer:${reference}` },
      "silent-price-940671",
    );
    expect(silentPrice.status).toBe(409);
    expect(silentPrice.body).toMatchObject({ reason: "intake_incomplete" });

    await control("/__control/restart-server", "POST");
    const resumed = await sendUpdate(
      { text: `intake:resume:${reference}` },
      "resume-consent-940671",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      draft: { step: "consent", version: 7 },
      question: { step: "consent", terms_version: 1 },
    });
    expect(resumed.body.message).toContain(termsText);

    const restartedPrice = await sendUpdate(
      { text: `price_offer:${reference}` },
      "restarted-price-940671",
    );
    expect(restartedPrice.status).toBe(409);
    expect(restartedPrice.body).toMatchObject({
      reason: "intake_incomplete",
    });

    const stored = await client.query(
      `SELECT d.status, d.current_step, d.version, o.intake_completed,
              (SELECT count(*)::int FROM orders_syntheticdataconsent c
               WHERE c.order_id = d.order_id) AS consents,
              (SELECT count(*)::int FROM quotes_priceoffer p
               WHERE p.order_id = d.order_id) AS offers
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      {
        status: "active",
        current_step: "consent",
        version: 7,
        intake_completed: false,
        consents: 0,
        offers: 0,
      },
    ]);
  } finally {
    await client.end();
  }
});
