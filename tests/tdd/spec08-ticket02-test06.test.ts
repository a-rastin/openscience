import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("The edit prompt returns to the current intake step, rejects stale prompts and returns Order detail after review", async () => {
  const state = readHarnessState();
  const senderId = "980801";
  const displayName = "مشتری 980801";
  const intakeReference = "title-prompt-intake-980801";
  const reviewReference = "title-prompt-review-980801";
  const oldTitle = "عنوان اولیه برای اعلان 980801";
  const intakeTitle = "عنوان تازه از اعلان 980801";
  const reviewOldTitle = "عنوان بررسی اولیه 980801";
  const reviewTitle = "عنوان بررسی تازه 980801";

  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        ...(retryKey ? { "Idempotency-Key": retryKey } : {}),
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    await sendUpdate({ kind: "message", text: "/start" }, "start-980801");
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;

    const intakeOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version)
       VALUES ($1, $2, $3, '', 'intake', 'thesis_proposal', 1) RETURNING id`,
      [customerId, intakeReference, oldTitle],
    );
    const intakeOrderId = intakeOrder.rows[0].id as number;
    const draft = await client.query(
      `INSERT INTO orders_intakedraft
         (customer_id, order_id, reference, offering, current_step, status, version, created_at, updated_at)
       VALUES ($1, $2, $3, 'thesis_proposal', 'advisors', 'active', 8, now(), now()) RETURNING id`,
      [customerId, intakeOrderId, intakeReference],
    );
    const draftId = draft.rows[0].id as number;
    for (const [field, value] of [
      ["university", "دانشگاه تهران"],
      ["degree", "masters"],
      ["major", "مهندسی برق"],
      ["title", oldTitle],
      ["study_type", "cohort"],
      ["student", "علی رضایی"],
      ["supervisors", "دکتر مریم احمدی"],
    ]) {
      await client.query(
        "INSERT INTO orders_intakeanswer (draft_id, field, value) VALUES ($1, $2, $3::jsonb)",
        [draftId, field, JSON.stringify(value)],
      );
    }

    const prompt = await sendUpdate(
      { kind: "callback", text: `edit_title:${intakeReference}:1` },
      "prompt-intake-980801",
    );
    expect(prompt.status).toBe(200);
    expect(prompt.body).toMatchObject({
      view: "title_edit_prompt",
      message: expect.stringContaining("عنوان"),
      buttons: [
        {
          text: "بازگشت به سفارش",
          action: `order:${intakeReference}`,
        },
      ],
    });

    const editedMessage = {
      kind: "message",
      text: intakeTitle,
    };
    const edited = await sendUpdate(
      editedMessage,
      "prompt-answer-intake-980801",
    );
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({
      view: "intake",
      message: "نام استاد(ان) مشاور خود را وارد کنید",
      question: { step: "advisors" },
      draft: {
        reference: intakeReference,
        step: "advisors",
        version: 8,
        answers: {
          title: intakeTitle,
          university: "دانشگاه تهران",
          supervisors: "دکتر مریم احمدی",
        },
      },
    });
    expect(edited.body.buttons).toEqual(
      expect.arrayContaining([
        {
          text: "رد کردن",
          action: `intake:answer:${intakeReference}:advisors:8`,
        },
      ]),
    );

    const replay = await sendUpdate(
      editedMessage,
      "prompt-answer-intake-980801",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(edited.body);

    const changed = await sendUpdate(
      { kind: "message", text: "عنوان متفاوت 980801" },
      "prompt-answer-intake-980801",
    );
    expect(changed.status).toBe(409);
    expect(changed.body).toEqual({
      reason: "retry_key_conflict",
      action: "use_new_retry_key",
    });

    const intakeStored = await client.query(
      `SELECT o.title, o.version, d.current_step, d.version AS draft_version,
              a.value #>> '{}' AS answer_title
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       JOIN orders_intakeanswer a ON a.draft_id = d.id AND a.field = 'title'
       WHERE o.id = $1`,
      [intakeOrderId],
    );
    expect(intakeStored.rows).toEqual([
      {
        title: intakeTitle,
        version: 2,
        current_step: "advisors",
        draft_version: 8,
        answer_title: intakeTitle,
      },
    ]);
    const prompts = await client.query(
      "SELECT count(*)::int AS count FROM orders_titleeditprompt WHERE customer_id = $1",
      [customerId],
    );
    expect(prompts.rows).toEqual([{ count: 0 }]);

    const reviewOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, $2, $3, '', 'awaiting_review', 'thesis_proposal', 2, TRUE) RETURNING id`,
      [customerId, reviewReference, reviewOldTitle],
    );
    const reviewOrderId = reviewOrder.rows[0].id as number;

    const stalePrompt = await sendUpdate(
      { kind: "callback", text: `edit_title:${reviewReference}:1` },
      "prompt-stale-review-980801",
    );
    expect(stalePrompt.status).toBe(409);
    expect(stalePrompt.body).toEqual({
      reason: "order_version_conflict",
      action: "open_order_detail",
      order: {
        reference: reviewReference,
        title: reviewOldTitle,
        version: 2,
      },
    });

    const reviewPrompt = await sendUpdate(
      { kind: "callback", text: `edit_title:${reviewReference}:2` },
      "prompt-review-980801",
    );
    expect(reviewPrompt.status).toBe(200);
    expect(reviewPrompt.body).toMatchObject({
      view: "title_edit_prompt",
      message: expect.stringContaining("عنوان"),
    });

    const reviewEdited = await sendUpdate(
      { kind: "message", text: reviewTitle },
      "prompt-answer-review-980801",
    );
    expect(reviewEdited.status).toBe(200);
    expect(reviewEdited.body).toMatchObject({
      view: "order_detail",
      order: {
        reference: reviewReference,
        title: reviewTitle,
        version: 3,
      },
    });
    expect(reviewEdited.body.message).toContain(reviewTitle);

    await client.query(
      "UPDATE orders_order SET state = 'accepted' WHERE id = $1",
      [reviewOrderId],
    );
    const lockedPrompt = await sendUpdate(
      { kind: "callback", text: `edit_title:${reviewReference}:3` },
      "prompt-locked-review-980801",
    );
    expect(lockedPrompt.status).toBe(409);
    expect(lockedPrompt.body).toEqual({
      reason: "title_locked",
      action: "open_order_detail",
      order: {
        reference: reviewReference,
        title: reviewTitle,
        version: 3,
      },
    });
  } finally {
    await client.end();
  }
}, 30_000);
