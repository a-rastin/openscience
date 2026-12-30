import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Each eligible form skips instructions and Discount Code independently while thesis writing shows neither", async () => {
  const state = readHarnessState();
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
    senderId: string,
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

  const answer = async (
    senderId: string,
    reference: string,
    step: string,
    version: number,
    value: string | null,
    retryKey: string,
    fileReference?: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}`,
    };
    if (value !== null) body.answer = value;
    if (fileReference !== undefined) body.file_reference = fileReference;
    return sendUpdate(senderId, body, retryKey);
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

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
       VALUES ($1, $2, $3, true, '/private/secret-t08')`,
      [order.rows[0].id, fileReference, purpose],
    );
  };

  const startOffering = async (senderId: string, offering: string) => {
    await sendUpdate(
      senderId,
      { kind: "message", text: "/start" },
      `start-${senderId}`,
    );
    const started = await sendUpdate(
      senderId,
      { text: `intake:start:${offering}` },
      `start-${offering}-${senderId}`,
    );
    expect(started.status).toBe(200);
    return started.body.draft.reference as string;
  };

  const skipOptionalStep = async (
    senderId: string,
    reference: string,
    step: string,
    version: number,
  ) => {
    const response = await answer(
      senderId,
      reference,
      step,
      version,
      null,
      `skip-${step}-${senderId}`,
    );
    expect(response.status).toBe(200);
    return response;
  };

  const expectOptionalSteps = async (
    senderId: string,
    reference: string,
    instructionsVersion: number,
  ) => {
    const atInstructions = await sendUpdate(
      senderId,
      { text: `intake:resume:${reference}` },
      `resume-instructions-${senderId}`,
    );
    expect(atInstructions.status).toBe(200);
    expect(atInstructions.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "instructions",
        version: instructionsVersion,
      },
      question: {
        step: "instructions",
        kind: "text",
        prompt: "توضیحات اضافه خود را وارد کنید",
        required: false,
      },
    });
    expect(atInstructions.body.message).toBe("توضیحات اضافه خود را وارد کنید");
    expect(atInstructions.body.message).toMatch(persian);
    const instructionButtons = atInstructions.body.buttons as Array<{
      text: string;
      action: string;
    }>;
    expect(instructionButtons).toContainEqual({
      text: "رد کردن",
      action: `intake:answer:${reference}:instructions:${instructionsVersion}`,
    });
    expect(instructionButtons).toContainEqual({
      text: "انصراف از فرم",
      action: `intake:discard:${reference}:${instructionsVersion}`,
    });

    const atDiscount = await skipOptionalStep(
      senderId,
      reference,
      "instructions",
      instructionsVersion,
    );
    expect(atDiscount.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "discount_code",
        version: instructionsVersion + 1,
        answers: { instructions: "" },
      },
      question: {
        step: "discount_code",
        kind: "text",
        prompt: "کد تخفیف خود را وارد کنید",
        required: false,
      },
    });
    expect(atDiscount.body.message).toMatch(persian);
    const discountButtons = atDiscount.body.buttons as Array<{
      text: string;
      action: string;
    }>;
    expect(discountButtons).toContainEqual({
      text: "رد کردن",
      action: `intake:answer:${reference}:discount_code:${instructionsVersion + 1}`,
    });

    const completed = await skipOptionalStep(
      senderId,
      reference,
      "discount_code",
      instructionsVersion + 1,
    );
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining("فرم سفارش تکمیل شد."),
      draft: {
        reference,
        step: "completed",
        version: instructionsVersion + 2,
        answers: { instructions: "", discount_code: "" },
      },
    });
  };

  try {
    await control("PUT", {
      memberships: {
        "940801": { status: "member" },
        "940802": { status: "member" },
        "940803": { status: "member" },
        "940804": { status: "member" },
        "940805": { status: "member" },
        "940806": { status: "member" },
      },
    });

    const thesisProposalSender = "940801";
    const thesisProposalRef = await startOffering(
      thesisProposalSender,
      "thesis_proposal",
    );
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["degree", 2, "masters"],
      ["major", 3, "پزشکی"],
      ["title", 4, "عنوان پروپوزال"],
      ["study_type", 5, "cohort"],
      ["student", 6, "علی رضایی"],
      ["supervisors", 7, "دکتر مریم احمدی"],
    ] as const) {
      expect(
        (
          await answer(
            thesisProposalSender,
            thesisProposalRef,
            step,
            version,
            value,
            `${step}-${thesisProposalSender}`,
          )
        ).status,
      ).toBe(200);
    }
    await skipOptionalStep(
      thesisProposalSender,
      thesisProposalRef,
      "advisors",
      8,
    );
    await expectOptionalSteps(thesisProposalSender, thesisProposalRef, 9);

    const researchSender = "940802";
    const researchRef = await startOffering(
      researchSender,
      "research_proposal",
    );
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه اصفهان"],
      ["title", 2, "عنوان طرح"],
      ["study_type", 3, "review"],
      ["main_researcher", 4, "دکتر سارا کریمی"],
    ] as const) {
      expect(
        (
          await answer(
            researchSender,
            researchRef,
            step,
            version,
            value,
            `${step}-${researchSender}`,
          )
        ).status,
      ).toBe(200);
    }
    await skipOptionalStep(
      researchSender,
      researchRef,
      "other_researchers",
      5,
    );
    await expectOptionalSteps(researchSender, researchRef, 6);

    const proposalEditingSender = "940803";
    const proposalEditingRef = await startOffering(
      proposalEditingSender,
      "proposal_editing",
    );
    const proposalFile = "proposal-file-940803";
    await addFile(proposalEditingRef, proposalFile, "proposal");
    expect(
      (
        await answer(
          proposalEditingSender,
          proposalEditingRef,
          "proposal",
          1,
          null,
          "proposal-940803",
          proposalFile,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          proposalEditingSender,
          proposalEditingRef,
          "comments",
          2,
          "اصلاحات متنی",
          "comments-940803",
        )
      ).status,
    ).toBe(200);
    await expectOptionalSteps(proposalEditingSender, proposalEditingRef, 3);

    const thesisEditingSender = "940804";
    const thesisEditingRef = await startOffering(
      thesisEditingSender,
      "thesis_editing",
    );
    const thesisFile = "thesis-file-940804";
    await addFile(thesisEditingRef, thesisFile, "thesis");
    expect(
      (
        await answer(
          thesisEditingSender,
          thesisEditingRef,
          "thesis",
          1,
          null,
          "thesis-940804",
          thesisFile,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          thesisEditingSender,
          thesisEditingRef,
          "comments",
          2,
          "اصلاحات پایان‌نامه",
          "comments-940804",
        )
      ).status,
    ).toBe(200);
    await expectOptionalSteps(thesisEditingSender, thesisEditingRef, 3);

    const paperSender = "940805";
    const paperRef = await startOffering(paperSender, "paper");
    expect(
      (
        await answer(
          paperSender,
          paperRef,
          "source_type",
          1,
          "thesis",
          "source-type-940805",
        )
      ).status,
    ).toBe(200);
    const paperFile = "paper-source-940805";
    await addFile(paperRef, paperFile, "source");
    expect(
      (
        await answer(
          paperSender,
          paperRef,
          "source",
          2,
          null,
          "source-940805",
          paperFile,
        )
      ).status,
    ).toBe(200);
    await expectOptionalSteps(paperSender, paperRef, 3);

    const thesisSender = "940806";
    const thesisRef = await startOffering(thesisSender, "thesis");
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه شیراز"],
      ["degree", 2, "phd"],
      ["major", 3, "شیمی"],
    ] as const) {
      expect(
        (
          await answer(
            thesisSender,
            thesisRef,
            step,
            version,
            value,
            `${step}-${thesisSender}`,
          )
        ).status,
      ).toBe(200);
    }
    const thesisProposalFile = "thesis-proposal-file-940806";
    await addFile(thesisRef, thesisProposalFile, "proposal");
    expect(
      (
        await answer(
          thesisSender,
          thesisRef,
          "proposal",
          4,
          null,
          "proposal-940806",
          thesisProposalFile,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          thesisSender,
          thesisRef,
          "findings",
          5,
          "no",
          "findings-940806",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          thesisSender,
          thesisRef,
          "data",
          6,
          "no",
          "data-940806",
        )
      ).status,
    ).toBe(200);
    const consent = await answer(
      thesisSender,
      thesisRef,
      "consent",
      7,
      "yes:1",
      "consent-940806",
    );
    expect(consent.status).toBe(200);
    expect(consent.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining("فرم سفارش تکمیل شد."),
      draft: {
        reference: thesisRef,
        step: "completed",
        version: 8,
      },
    });
    expect(
      Object.keys(consent.body.draft.answers as Record<string, unknown>),
    ).not.toContain("instructions");
    expect(
      Object.keys(consent.body.draft.answers as Record<string, unknown>),
    ).not.toContain("discount_code");

    const orders = await client.query(
      `SELECT o.reference, o.intake_completed, d.status
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = ANY($1::text[])
       ORDER BY o.reference`,
      [
        [
          thesisProposalRef,
          researchRef,
          proposalEditingRef,
          thesisEditingRef,
          paperRef,
          thesisRef,
        ],
      ],
    );
    expect(orders.rows).toHaveLength(6);
    expect(
      orders.rows.every(
        (row) =>
          row.intake_completed === true && row.status === "completed",
      ),
    ).toBe(true);
  } finally {
    await client.end();
  }
});
