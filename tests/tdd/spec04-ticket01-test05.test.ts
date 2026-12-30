import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Explicit discard allows a fresh form, rejects late old answers and preserves a quoted Order and its obligations", async () => {
  const state = readHarnessState();
  const senderId = "940406";
  const displayName = "مشتری 940406";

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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940406");

    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940406",
    );
    expect(started.status).toBe(200);
    const oldReference = started.body.draft.reference as string;

    const masters = await client.query(
      "SELECT id::int AS id FROM catalog_degree WHERE key = 'masters'",
    );
    const oldDraft = await client.query(
      "SELECT id::int AS id FROM orders_intakedraft WHERE reference = $1",
      [oldReference],
    );
    const oldDraftId = oldDraft.rows[0].id as number;
    await client.query(
      `UPDATE orders_order
       SET intake_completed = TRUE, degree_id = $2,
           title = $3, researcher_name = $4
       WHERE reference = $1`,
      [
        oldReference,
        masters.rows[0].id,
        "عنوان قدیمی",
        "علی رضایی",
      ],
    );
    await client.query(
      `UPDATE orders_intakedraft
       SET status = 'completed', current_step = 'completed'
       WHERE reference = $1`,
      [oldReference],
    );
    await client.query(
      `INSERT INTO orders_intakeanswer (draft_id, field, value)
       VALUES
         ($1, 'university', to_jsonb($2::text)),
         ($1, 'degree', to_jsonb($3::text)),
         ($1, 'major', to_jsonb($4::text)),
         ($1, 'title', to_jsonb($5::text)),
         ($1, 'study_type', to_jsonb($6::text)),
         ($1, 'student', to_jsonb($7::text)),
         ($1, 'supervisors', to_jsonb($8::text))`,
      [
        oldDraftId,
        "دانشگاه قدیمی",
        "masters",
        "مهندسی",
        "عنوان قدیمی",
        "cohort",
        "علی رضایی",
        "دکتر مریم احمدی",
      ],
    );
    const presented = await sendUpdate(
      { text: `price_offer:${oldReference}` },
      "price-offer-940406",
    );
    expect(presented.status).toBe(200);
    const offerReference = presented.body.price_offer.reference as string;
    const selected = await sendUpdate(
      { text: `select:${offerReference}:rush` },
      "select-rush-940406",
    );
    expect(selected.status).toBe(200);
    expect(selected.body.quote).toMatchObject({
      order_reference: oldReference,
      option: "rush",
      total: 850,
      deposit: 425,
      final_payment: 425,
    });

    const quoteStateBefore = await client.query(
      `SELECT o.state, q.option, q.total, q.duration,
              array_agg(p.kind || ':' || p.amount || ':' || p.status
                        ORDER BY p.kind) AS obligations
       FROM orders_order o
       JOIN quotes_quote q ON q.order_id = o.id
       JOIN payments_paymentobligation p ON p.quote_id = q.id
       WHERE o.reference = $1
       GROUP BY o.state, q.option, q.total, q.duration`,
      [oldReference],
    );

    const discarded = await sendUpdate(
      { text: `intake:discard:${oldReference}:1` },
      "discard-940406",
    );
    expect(discarded.status).toBe(200);
    expect(discarded.body).toMatchObject({
      view: "intake_discarded",
      draft: {
        reference: oldReference,
        offering: "thesis_proposal",
        status: "discarded",
        version: 2,
      },
    });

    const lateAnswer = await sendUpdate(
      {
        text: `intake:answer:${oldReference}:university:1`,
        answer: "دانشگاه قدیمی",
      },
      "late-answer-940406",
    );
    expect(lateAnswer.status).toBe(404);
    expect(lateAnswer.body).toMatchObject({
      reason: "draft_not_found",
      action: "return_to_main_menu",
    });

    const fresh = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-fresh-940406",
    );
    expect(fresh.status).toBe(200);
    const freshReference = fresh.body.draft.reference as string;
    expect(freshReference).not.toBe(oldReference);
    expect(fresh.body).toMatchObject({
      draft: {
        offering: "thesis_proposal",
        step: "university",
        version: 1,
        answers: {},
      },
    });

    const freshAnswer = await sendUpdate(
      {
        text: `intake:answer:${freshReference}:university:1`,
        answer: "دانشگاه تازه",
      },
      "fresh-answer-940406",
    );
    expect(freshAnswer.status).toBe(200);
    expect(freshAnswer.body.draft).toMatchObject({
      step: "degree",
      version: 2,
      answers: { university: "دانشگاه تازه" },
    });

    const lateOldAfterFresh = await sendUpdate(
      {
        text: `intake:answer:${oldReference}:degree:1:phd`,
      },
      "late-old-after-fresh-940406",
    );
    expect(lateOldAfterFresh.status).toBe(404);

    const quoteStateAfter = await client.query(
      `SELECT o.state, q.option, q.total, q.duration,
              array_agg(p.kind || ':' || p.amount || ':' || p.status
                        ORDER BY p.kind) AS obligations
       FROM orders_order o
       JOIN quotes_quote q ON q.order_id = o.id
       JOIN payments_paymentobligation p ON p.quote_id = q.id
       WHERE o.reference = $1
       GROUP BY o.state, q.option, q.total, q.duration`,
      [oldReference],
    );
    expect(quoteStateAfter.rows).toEqual(quoteStateBefore.rows);
    expect(quoteStateAfter.rows).toEqual([
      {
        state: "awaiting_deposit",
        option: "rush",
        total: 850,
        duration: 3,
        obligations: ["deposit:425:unpaid", "final_payment:425:unpaid"],
      },
    ]);

    const drafts = await client.query(
      `SELECT d.reference, d.status, d.current_step, d.version
       FROM orders_intakedraft d
       JOIN access_customer c ON c.id = d.customer_id
       WHERE c.telegram_id = $1
       ORDER BY d.id`,
      [senderId],
    );
    expect(drafts.rows).toEqual([
      {
        reference: oldReference,
        status: "discarded",
        current_step: "completed",
        version: 2,
      },
      {
        reference: freshReference,
        status: "active",
        current_step: "degree",
        version: 2,
      },
    ]);
    const active = await client.query(
      `SELECT count(*)::int AS count
       FROM orders_intakedraft d
       JOIN access_customer c ON c.id = d.customer_id
       WHERE c.telegram_id = $1 AND d.status = 'active'`,
      [senderId],
    );
    expect(active.rows).toEqual([{ count: 1 }]);
    const oldAnswers = await client.query(
      `SELECT a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1
       ORDER BY a.field`,
      [oldReference],
    );
    expect(oldAnswers.rows).toEqual([
      { field: "degree", value: "masters" },
      { field: "major", value: "مهندسی" },
      { field: "student", value: "علی رضایی" },
      { field: "study_type", value: "cohort" },
      { field: "supervisors", value: "دکتر مریم احمدی" },
      { field: "title", value: "عنوان قدیمی" },
      { field: "university", value: "دانشگاه قدیمی" },
    ]);
    const freshAnswers = await client.query(
      `SELECT a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1`,
      [freshReference],
    );
    expect(freshAnswers.rows).toEqual([
      { field: "university", value: "دانشگاه تازه" },
    ]);
  } finally {
    await client.end();
  }
});
