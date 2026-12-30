import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("All six offerings complete through the bot with every branch showing current totals and durations", async () => {
  const state = readHarnessState();
  const senderId = "940905";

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
        display_name: "مشتری 940905",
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

  let keyCounter = 0;
  const nextKey = (prefix: string) => {
    keyCounter += 1;
    return `${prefix}-940905-${keyCounter}`;
  };

  const answer = async (
    reference: string,
    step: string,
    version: number,
    value: string | null,
    fileReference?: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}${
        value === null ? "" : `:${value}`
      }`,
    };
    if (value !== null) body.answer = value;
    if (fileReference !== undefined) body.file_reference = fileReference;
    return sendUpdate(body, nextKey(step));
  };

  const addFile = async (
    reference: string,
    fileReference: string,
    purpose: string,
  ) => {
    const order = await client.query(
      "SELECT id::int AS id FROM orders_order WHERE reference = $1",
      [reference],
    );
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, $3, true, '/private/secret-t09')`,
      [order.rows[0].id, fileReference, purpose],
    );
  };

  const startOffering = async (offering: string) => {
    const started = await sendUpdate(
      { text: `intake:start:${offering}` },
      nextKey(`start-${offering}`),
    );
    expect(started.status).toBe(200);
    return started.body.draft.reference as string;
  };

  const skip = async (
    reference: string,
    step: string,
    version: number,
  ) => {
    const response = await answer(reference, step, version, null);
    expect(response.status).toBe(200);
    return response;
  };

  const expectCompleted = async (
    completed: { status: number; body: Record<string, unknown> },
    reference: string,
    standard: { total: number; days: number },
    rush: { total: number; days: number },
  ) => {
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        step: "completed",
      },
      price_offer: {
        order_reference: reference,
        reference: expect.any(String),
        standard,
        rush,
      },
    });
    const message = completed.body.message as string;
    expect(message).toContain("فرم سفارش تکمیل شد.");
    expect(message).toContain(standard.total.toLocaleString("en-US"));
    expect(message).toContain(rush.total.toLocaleString("en-US"));
    expect(message).toContain(`${standard.days} روز`);
    expect(message).toContain(`${rush.days} روز`);
    const offerReference = (completed.body.price_offer as {
      reference: string;
    }).reference;
    expect(completed.body.buttons).toEqual([
      {
        text: "انتخاب عادی",
        action: `select:${offerReference}:standard`,
      },
      {
        text: "انتخاب فوری",
        action: `select:${offerReference}:rush`,
      },
    ]);
  };

  try {
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      nextKey("start-message"),
    );

    const proposalReference = await startOffering("thesis_proposal");
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["degree", 2, "masters"],
      ["major", 3, "بیوانفورماتیک کاربردی"],
      ["title", 4, "عنوان پروپوزال"],
      ["study_type", 5, "unknown"],
      ["student", 6, "علی رضایی"],
      ["supervisors", 7, "دکتر مریم احمدی"],
    ] as const) {
      expect(
        (await answer(proposalReference, step, version, value)).status,
      ).toBe(200);
    }
    await skip(proposalReference, "advisors", 8);
    await skip(proposalReference, "instructions", 9);
    await expectCompleted(
      await skip(proposalReference, "discount_code", 10),
      proposalReference,
      { total: 700, days: 7 },
      { total: 850, days: 3 },
    );

    const researchReference = await startOffering("research_proposal");
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه اصفهان"],
      ["title", 2, "عنوان طرح تحقیقاتی"],
      ["study_type", 3, "review"],
      ["main_researcher", 4, "دکتر سارا کریمی"],
    ] as const) {
      expect(
        (await answer(researchReference, step, version, value)).status,
      ).toBe(200);
    }
    await skip(researchReference, "other_researchers", 5);
    await skip(researchReference, "instructions", 6);
    await expectCompleted(
      await skip(researchReference, "discount_code", 7),
      researchReference,
      { total: 800, days: 7 },
      { total: 950, days: 3 },
    );

    const textEditingReference = await startOffering("proposal_editing");
    await addFile(
      textEditingReference,
      "proposal-text-940905",
      "proposal",
    );
    expect(
      (
        await answer(
          textEditingReference,
          "proposal",
          1,
          null,
          "proposal-text-940905",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          textEditingReference,
          "comments",
          2,
          "اصلاحات متنی",
        )
      ).status,
    ).toBe(200);
    await skip(textEditingReference, "instructions", 3);
    await expectCompleted(
      await skip(textEditingReference, "discount_code", 4),
      textEditingReference,
      { total: 800, days: 7 },
      { total: 950, days: 3 },
    );

    const fileEditingReference = await startOffering("thesis_editing");
    await addFile(fileEditingReference, "thesis-file-940905", "thesis");
    await addFile(
      fileEditingReference,
      "comments-file-940905",
      "comments",
    );
    expect(
      (
        await answer(
          fileEditingReference,
          "thesis",
          1,
          null,
          "thesis-file-940905",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          fileEditingReference,
          "comments",
          2,
          null,
          "comments-file-940905",
        )
      ).status,
    ).toBe(200);
    await skip(fileEditingReference, "instructions", 3);
    await expectCompleted(
      await skip(fileEditingReference, "discount_code", 4),
      fileEditingReference,
      { total: 800, days: 7 },
      { total: 950, days: 3 },
    );

    const bothEditingReference = await startOffering("proposal_editing");
    await addFile(bothEditingReference, "proposal-both-940905", "proposal");
    await addFile(bothEditingReference, "comments-both-940905", "comments");
    expect(
      (
        await answer(
          bothEditingReference,
          "proposal",
          1,
          null,
          "proposal-both-940905",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          bothEditingReference,
          "comments",
          2,
          "اصلاحات متنی و فایل",
          "comments-both-940905",
        )
      ).status,
    ).toBe(200);
    await skip(bothEditingReference, "instructions", 3);
    await expectCompleted(
      await skip(bothEditingReference, "discount_code", 4),
      bothEditingReference,
      { total: 800, days: 7 },
      { total: 950, days: 3 },
    );

    const paperThesisReference = await startOffering("paper");
    expect(
      (
        await answer(
          paperThesisReference,
          "source_type",
          1,
          "thesis",
        )
      ).status,
    ).toBe(200);
    await addFile(
      paperThesisReference,
      "paper-thesis-source-940905",
      "source",
    );
    expect(
      (
        await answer(
          paperThesisReference,
          "source",
          2,
          null,
          "paper-thesis-source-940905",
        )
      ).status,
    ).toBe(200);
    await skip(paperThesisReference, "instructions", 3);
    await expectCompleted(
      await skip(paperThesisReference, "discount_code", 4),
      paperThesisReference,
      { total: 800, days: 7 },
      { total: 950, days: 3 },
    );

    const paperResearchReference = await startOffering("paper");
    expect(
      (
        await answer(
          paperResearchReference,
          "source_type",
          1,
          "research_project",
        )
      ).status,
    ).toBe(200);
    await addFile(
      paperResearchReference,
      "paper-research-source-940905",
      "source",
    );
    expect(
      (
        await answer(
          paperResearchReference,
          "source",
          2,
          null,
          "paper-research-source-940905",
        )
      ).status,
    ).toBe(200);
    await skip(paperResearchReference, "instructions", 3);
    await expectCompleted(
      await skip(paperResearchReference, "discount_code", 4),
      paperResearchReference,
      { total: 800, days: 7 },
      { total: 950, days: 3 },
    );

    const startThesis = async () => {
      const reference = await startOffering("thesis");
      for (const [step, version, value] of [
        ["university", 1, "دانشگاه مشهد"],
        ["degree", 2, "masters"],
        ["major", 3, "پزشکی هسته‌ای"],
      ] as const) {
        expect(
          (await answer(reference, step, version, value)).status,
        ).toBe(200);
      }
      const proposalFile = `thesis-proposal-${reference}`;
      await addFile(reference, proposalFile, "proposal");
      expect(
        (
          await answer(reference, "proposal", 4, null, proposalFile)
        ).status,
      ).toBe(200);
      return reference;
    };

    const findingsReference = await startThesis();
    expect(
      (
        await answer(findingsReference, "findings", 5, "yes")
      ).status,
    ).toBe(200);
    await addFile(
      findingsReference,
      "findings-file-940905",
      "findings_file",
    );
    await expectCompleted(
      await answer(
        findingsReference,
        "findings_file",
        6,
        null,
        "findings-file-940905",
      ),
      findingsReference,
      { total: 2500, days: 21 },
      { total: 3300, days: 7 },
    );

    const dataReference = await startThesis();
    expect(
      (
        await answer(dataReference, "findings", 5, "no")
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(dataReference, "data", 6, "yes")
      ).status,
    ).toBe(200);
    await addFile(dataReference, "data-file-940905", "data_file");
    await expectCompleted(
      await answer(
        dataReference,
        "data_file",
        7,
        null,
        "data-file-940905",
      ),
      dataReference,
      { total: 2500, days: 21 },
      { total: 3300, days: 7 },
    );

    const consentReference = await startThesis();
    expect(
      (
        await answer(consentReference, "findings", 5, "no")
      ).status,
    ).toBe(200);
    const atConsent = await answer(
      consentReference,
      "data",
      6,
      "no",
    );
    expect(atConsent.status).toBe(200);
    const termsVersion = atConsent.body.question.terms_version as number;
    await expectCompleted(
      await answer(
        consentReference,
        "consent",
        7,
        `yes:${termsVersion}`,
      ),
      consentReference,
      { total: 2500, days: 21 },
      { total: 3300, days: 7 },
    );

    const stored = await client.query(
      `SELECT count(*)::int AS completed,
              (SELECT count(*)::int FROM quotes_quote q
               JOIN orders_order o ON o.id = q.order_id
               JOIN access_customer c ON c.id = o.customer_id
               WHERE c.telegram_id = $1) AS quotes
       FROM orders_intakedraft
       WHERE customer_id = (
         SELECT id FROM access_customer WHERE telegram_id = $1
       ) AND status = 'completed'`,
      [senderId],
    );
    expect(stored.rows).toEqual([{ completed: 10, quotes: 0 }]);
  } finally {
    await client.end();
  }
}, 30000);
