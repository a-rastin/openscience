import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Other researchers can be supplied or skipped after resume and the researcher names stay with the owning Customer", async () => {
  const state = readHarnessState();
  const suppliedSenderId = "940303";
  const skippedSenderId = "940304";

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

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  const reachOtherResearchers = async (
    senderId: string,
    university: string,
    title: string,
    mainResearcher: string,
  ) => {
    await sendUpdate(
      senderId,
      { kind: "message", text: "/start" },
      `start-${senderId}`,
    );
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:research_proposal" },
      `start-research-${senderId}`,
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    for (const [step, version, answer] of [
      ["university", "1", university],
      ["title", "2", title],
      ["study_type", "3", "review"],
      ["main_researcher", "4", mainResearcher],
    ] as const) {
      const response = await sendUpdate(
        senderId,
        { text: `intake:answer:${reference}:${step}:${version}`, answer },
        `${step}-${senderId}`,
      );
      expect(response.status).toBe(200);
    }
    const atOtherResearchers = await sendUpdate(
      senderId,
      { text: `intake:resume:${reference}` },
      `resume-before-other-${senderId}`,
    );
    expect(atOtherResearchers.status).toBe(200);
    expect(atOtherResearchers.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "research_proposal",
        step: "other_researchers",
        version: 5,
        answers: {
          university,
          title,
          study_type: "review",
          main_researcher: mainResearcher,
        },
      },
      question: {
        step: "other_researchers",
        prompt: "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
        required: false,
      },
    });
    return { reference, view: atOtherResearchers.body };
  };

  try {
    await control("PUT", {
      memberships: {
        [suppliedSenderId]: { status: "member" },
        [skippedSenderId]: { status: "member" },
      },
    });

    const supplied = await reachOtherResearchers(
      suppliedSenderId,
      "دانشگاه اصفهان",
      "بررسی کیفیت خواب",
      "دکتر مریم احمدی",
    );
    const suppliedButtons = supplied.view.buttons as Array<{
      text: string;
      action: string;
    }>;
    expect(suppliedButtons).toContainEqual({
      text: "رد کردن",
      action: `intake:answer:${supplied.reference}:other_researchers:5`,
    });

    const skipped = await reachOtherResearchers(
      skippedSenderId,
      "دانشگاه مشهد",
      "بررسی درد مزمن",
      "دکتر حسین رضایی",
    );
    const skippedButtons = skipped.view.buttons as Array<{
      text: string;
      action: string;
    }>;
    expect(skippedButtons).toContainEqual({
      text: "رد کردن",
      action: `intake:answer:${skipped.reference}:other_researchers:5`,
    });

    expect(
      (
        await fetch(`${state.telegramApiBaseUrl}/__control/restart-server`, {
          method: "POST",
        })
      ).status,
    ).toBe(200);

    const suppliedResume = await sendUpdate(
      suppliedSenderId,
      { text: `intake:resume:${supplied.reference}` },
      `resume-after-restart-supplied-${suppliedSenderId}`,
    );
    expect(suppliedResume.status).toBe(200);
    expect(suppliedResume.body.draft).toMatchObject({
      reference: supplied.reference,
      step: "other_researchers",
      version: 5,
      answers: {
        main_researcher: "دکتر مریم احمدی",
      },
    });
    const skippedResume = await sendUpdate(
      skippedSenderId,
      { text: `intake:resume:${skipped.reference}` },
      `resume-after-restart-skipped-${skippedSenderId}`,
    );
    expect(skippedResume.status).toBe(200);
    expect(skippedResume.body.draft).toMatchObject({
      reference: skipped.reference,
      step: "other_researchers",
      version: 5,
      answers: {
        main_researcher: "دکتر حسین رضایی",
      },
    });

    const otherResearchers = "دکتر نگار رضایی و علی کریمی";
    const completedSupplied = await sendUpdate(
      suppliedSenderId,
      {
        text: `intake:answer:${supplied.reference}:other_researchers:5`,
        answer: otherResearchers,
      },
      `other-researchers-supplied-${suppliedSenderId}`,
    );
    expect(completedSupplied.status).toBe(200);
    expect(completedSupplied.body).toMatchObject({
      view: "intake",
      draft: {
        reference: supplied.reference,
        offering: "research_proposal",
        step: "instructions",
        version: 6,
        answers: {
          university: "دانشگاه اصفهان",
          title: "بررسی کیفیت خواب",
          study_type: "review",
          main_researcher: "دکتر مریم احمدی",
          other_researchers: otherResearchers,
        },
      },
    });

    const completedSkipped = await sendUpdate(
      skippedSenderId,
      { text: `intake:answer:${skipped.reference}:other_researchers:5` },
      `other-researchers-skipped-${skippedSenderId}`,
    );
    expect(completedSkipped.status).toBe(200);
    expect(completedSkipped.body).toMatchObject({
      view: "intake",
      draft: {
        reference: skipped.reference,
        offering: "research_proposal",
        step: "instructions",
        version: 6,
        answers: {
          university: "دانشگاه مشهد",
          title: "بررسی درد مزمن",
          study_type: "review",
          main_researcher: "دکتر حسین رضایی",
          other_researchers: "",
        },
      },
    });

    for (const [senderId, reference] of [
      [suppliedSenderId, supplied.reference],
      [skippedSenderId, skipped.reference],
    ] as const) {
      const instructionsSkipped = await sendUpdate(
        senderId,
        { text: `intake:answer:${reference}:instructions:6` },
        `instructions-${senderId}`,
      );
      expect(instructionsSkipped.status).toBe(200);
      expect(instructionsSkipped.body.draft.step).toBe("discount_code");
      const finished = await sendUpdate(
        senderId,
        { text: `intake:answer:${reference}:discount_code:7` },
        `discount-${senderId}`,
      );
      expect(finished.status).toBe(200);
      expect(finished.body).toMatchObject({
        view: "intake_completed",
        draft: {
          reference,
          step: "completed",
          version: 8,
          answers: {
            instructions: "",
            discount_code: "",
          },
        },
      });
    }

    const orders = await client.query(
      `SELECT o.title, o.researcher_name, o.intake_completed,
              c.telegram_id AS owner_telegram_id
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       JOIN access_customer c ON c.id = o.customer_id
       WHERE d.reference IN ($1, $2)
       ORDER BY d.reference = $1 DESC`,
      [supplied.reference, skipped.reference],
    );
    expect(orders.rows).toEqual([
      {
        title: "بررسی کیفیت خواب",
        researcher_name: "دکتر مریم احمدی",
        intake_completed: true,
        owner_telegram_id: suppliedSenderId,
      },
      {
        title: "بررسی درد مزمن",
        researcher_name: "دکتر حسین رضایی",
        intake_completed: true,
        owner_telegram_id: skippedSenderId,
      },
    ]);
  } finally {
    await client.end();
  }
});
