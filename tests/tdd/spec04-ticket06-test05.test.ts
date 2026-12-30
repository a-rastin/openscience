import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Missing promised files never become negative answers and only two explicit negatives reach consent with pricing blocked", async () => {
  const state = readHarnessState();
  const promisedSenderId = "940651";
  const negativeSenderId = "940652";

  const control = async (url: string, method: string, body?: unknown) => {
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
    identity: string,
    name: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": identity,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: name,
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

  const prepareProposal = async (reference: string, fileReference: string) => {
    const order = await client.query(
      "SELECT id::int AS id FROM orders_order WHERE reference = $1",
      [reference],
    );
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, 'proposal', true, '/private/secret-940651')`,
      [order.rows[0].id, fileReference],
    );
  };

  const answer = async (
    identity: string,
    name: string,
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
    if (value !== null) {
      body.answer = value;
    }
    if (fileReference !== undefined) {
      body.file_reference = fileReference;
    }
    return sendUpdate(identity, name, body, retryKey);
  };

  try {
    await control(`${state.telegramApiBaseUrl}/__control`, "PUT", {
      memberships: {
        [promisedSenderId]: { status: "member" },
        [negativeSenderId]: { status: "member" },
      },
    });
    await sendUpdate(
      promisedSenderId,
      "مشتری 940651",
      { kind: "message", text: "/start" },
      "start-940651",
    );
    await sendUpdate(
      negativeSenderId,
      "مشتری 940652",
      { kind: "message", text: "/start" },
      "start-940652",
    );

    const promisedStart = await sendUpdate(
      promisedSenderId,
      "مشتری 940651",
      { text: "intake:start:thesis" },
      "start-thesis-940651",
    );
    expect(promisedStart.status).toBe(200);
    const promisedReference = promisedStart.body.draft.reference as string;
    const proposalOne = "private-proposal-940651";
    await prepareProposal(promisedReference, proposalOne);
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تبریز"],
      ["degree", 2, "masters"],
      ["major", 3, "مهندسی پزشکی"],
    ] as const) {
      const response = await answer(
        promisedSenderId,
        "مشتری 940651",
        promisedReference,
        step,
        version,
        value,
        `answer-${step}-940651`,
      );
      expect(response.status).toBe(200);
    }
    const proposalOneAnswer = await answer(
      promisedSenderId,
      "مشتری 940651",
      promisedReference,
      "proposal",
      4,
      null,
      "proposal-940651",
      proposalOne,
    );
    expect(proposalOneAnswer.status).toBe(200);
    const findingsYes = await answer(
      promisedSenderId,
      "مشتری 940651",
      promisedReference,
      "findings",
      5,
      "yes",
      "findings-yes-940651",
    );
    expect(findingsYes.status).toBe(200);
    expect(findingsYes.body).toMatchObject({
      draft: { step: "findings_file", version: 6 },
    });

    const missingFindings = await answer(
      promisedSenderId,
      "مشتری 940651",
      promisedReference,
      "findings_file",
      6,
      null,
      "missing-findings-940651",
    );
    expect(missingFindings.status).toBe(400);
    expect(missingFindings.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference: promisedReference,
        step: "findings_file",
        version: 6,
        answers: { findings: "yes" },
      },
      question: {
        step: "findings_file",
        kind: "file",
        prompt: "فایل فصل یافته‌ها را ارسال کنید.",
      },
    });
    const promisedStored = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'findings') AS findings,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field IN ('data', 'consent')) AS negative
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [promisedReference],
    );
    expect(promisedStored.rows).toEqual([
      {
        current_step: "findings_file",
        version: 6,
        findings: "yes",
        negative: 0,
      },
    ]);

    const negativeStart = await sendUpdate(
      negativeSenderId,
      "مشتری 940652",
      { text: "intake:start:thesis" },
      "start-thesis-940652",
    );
    expect(negativeStart.status).toBe(200);
    const negativeReference = negativeStart.body.draft.reference as string;
    const proposalTwo = "private-proposal-940652";
    await prepareProposal(negativeReference, proposalTwo);
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه گیلان"],
      ["degree", 2, "phd"],
      ["major", 3, "شیمی کاربردی"],
    ] as const) {
      const response = await answer(
        negativeSenderId,
        "مشتری 940652",
        negativeReference,
        step,
        version,
        value,
        `answer-${step}-940652`,
      );
      expect(response.status).toBe(200);
    }
    const proposalTwoAnswer = await answer(
      negativeSenderId,
      "مشتری 940652",
      negativeReference,
      "proposal",
      4,
      null,
      "proposal-940652",
      proposalTwo,
    );
    expect(proposalTwoAnswer.status).toBe(200);

    const findingsNo = await answer(
      negativeSenderId,
      "مشتری 940652",
      negativeReference,
      "findings",
      5,
      "no",
      "findings-no-940652",
    );
    expect(findingsNo.status).toBe(200);
    expect(findingsNo.body).toMatchObject({
      draft: { step: "data", version: 6, answers: { findings: "no" } },
      question: {
        step: "data",
        kind: "choice",
        prompt: "آیا داده‌های مطالعه شما آماده می‌باشد؟",
      },
    });

    const dataNo = await answer(
      negativeSenderId,
      "مشتری 940652",
      negativeReference,
      "data",
      6,
      "no",
      "data-no-940652",
    );
    expect(dataNo.status).toBe(200);
    expect(dataNo.body).toMatchObject({
      view: "intake",
      draft: {
        reference: negativeReference,
        offering: "thesis",
        step: "consent",
        version: 7,
        answers: { findings: "no", data: "no" },
      },
      question: {
        step: "consent",
        prompt: "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
      },
    });
    expect(dataNo.body.message).toContain("داده‌های سنتتیک");
    const consentStored = await client.query(
      `SELECT d.status, d.current_step, d.version, o.intake_completed,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'consent') AS consent_answers
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [negativeReference],
    );
    expect(consentStored.rows).toEqual([
      {
        status: "active",
        current_step: "consent",
        version: 7,
        intake_completed: false,
        consent_answers: 0,
      },
    ]);

    const priceOffer = await sendUpdate(
      negativeSenderId,
      "مشتری 940652",
      { text: `price_offer:${negativeReference}` },
      "price-at-consent-940652",
    );
    expect(priceOffer.status).toBe(409);
    expect(priceOffer.body).toMatchObject({
      reason: "intake_incomplete",
    });
    const offers = await client.query(
      `SELECT count(*)::int AS count FROM quotes_priceoffer p
       JOIN orders_order o ON o.id = p.order_id
       WHERE o.reference = $1`,
      [negativeReference],
    );
    expect(offers.rows).toEqual([{ count: 0 }]);
  } finally {
    await client.end();
  }
});
