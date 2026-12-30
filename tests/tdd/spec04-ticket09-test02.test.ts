import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Forged completion flags missing required files and absent consent never create a Price Offer or Quote", async () => {
  const state = readHarnessState();
  const forgedSender = "940902";
  const missingFileSender = "940903";
  const consentSender = "940904";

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

  try {
    await control("PUT", {
      memberships: {
        [forgedSender]: { status: "member" },
        [missingFileSender]: { status: "member" },
        [consentSender]: { status: "member" },
      },
    });

    const forgedReference = await startOffering(
      forgedSender,
      "thesis_proposal",
    );
    await client.query(
      `UPDATE orders_order
       SET intake_completed = TRUE
       WHERE reference = $1`,
      [forgedReference],
    );
    await client.query(
      `UPDATE orders_intakedraft
       SET status = 'completed', current_step = 'completed'
       WHERE reference = $1`,
      [forgedReference],
    );
    const forged = await sendUpdate(
      forgedSender,
      { text: `price_offer:${forgedReference}` },
      "price-forged-940902",
    );
    expect(forged.status).toBe(409);
    expect(forged.body).toMatchObject({ reason: "intake_incomplete" });
    expect(forged.body).not.toHaveProperty("price_offer");

    const missingFileReference = await startOffering(
      missingFileSender,
      "proposal_editing",
    );
    const missingDraft = await client.query(
      `SELECT d.id::int AS draft_id, d.order_id::int AS order_id
       FROM orders_intakedraft d
       WHERE d.reference = $1`,
      [missingFileReference],
    );
    const missingDraftId = missingDraft.rows[0].draft_id as number;
    const missingOrderId = missingDraft.rows[0].order_id as number;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, 'proposal', false, '/private/secret-940903')`,
      [missingOrderId, "missing-proposal-940903"],
    );
    await client.query(
      `INSERT INTO orders_intakeanswer (draft_id, field, value)
       VALUES ($1, 'proposal', to_jsonb($2::text)),
              ($1, 'comments', to_jsonb($3::text))`,
      [missingDraftId, "missing-proposal-940903", "اصلاحات متنی"],
    );
    await client.query(
      `UPDATE orders_intakedraft
       SET status = 'completed', current_step = 'completed'
       WHERE id = $1`,
      [missingDraftId],
    );
    await client.query(
      `UPDATE orders_order
       SET intake_completed = TRUE
       WHERE id = $1`,
      [missingOrderId],
    );
    const missingFile = await sendUpdate(
      missingFileSender,
      { text: `price_offer:${missingFileReference}` },
      "price-missing-file-940903",
    );
    expect(missingFile.status).toBe(409);
    expect(missingFile.body).toMatchObject({ reason: "intake_incomplete" });
    expect(missingFile.body).not.toHaveProperty("price_offer");

    const consentReference = await startOffering(consentSender, "thesis");
    const consentDraft = await client.query(
      `SELECT d.id::int AS draft_id, d.order_id::int AS order_id
       FROM orders_intakedraft d
       WHERE d.reference = $1`,
      [consentReference],
    );
    const consentDraftId = consentDraft.rows[0].draft_id as number;
    const consentOrderId = consentDraft.rows[0].order_id as number;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, 'proposal', true, '/private/secret-940904')`,
      [consentOrderId, "consent-proposal-940904"],
    );
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه اصفهان"],
      ["degree", 2, "masters"],
      ["major", 3, "آمار"],
    ] as const) {
      const response = await sendUpdate(
        consentSender,
        {
          text: `intake:answer:${consentReference}:${step}:${version}`,
          answer: value,
        },
        `answer-${step}-940904`,
      );
      expect(response.status).toBe(200);
    }
    expect(
      (
        await sendUpdate(
          consentSender,
          {
            text: `intake:answer:${consentReference}:proposal:4`,
            file_reference: "consent-proposal-940904",
          },
          "answer-proposal-940904",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          consentSender,
          {
            text: `intake:answer:${consentReference}:findings:5:no`,
          },
          "answer-findings-940904",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          consentSender,
          {
            text: `intake:answer:${consentReference}:data:6:no`,
          },
          "answer-data-940904",
        )
      ).status,
    ).toBe(200);
    await client.query(
      `UPDATE orders_intakedraft
       SET status = 'completed', current_step = 'completed'
       WHERE id = $1`,
      [consentDraftId],
    );
    await client.query(
      `UPDATE orders_order
       SET intake_completed = TRUE
       WHERE id = $1`,
      [consentOrderId],
    );
    const absentConsent = await sendUpdate(
      consentSender,
      { text: `price_offer:${consentReference}` },
      "price-absent-consent-940904",
    );
    expect(absentConsent.status).toBe(409);
    expect(absentConsent.body).toMatchObject({ reason: "intake_incomplete" });
    expect(absentConsent.body).not.toHaveProperty("price_offer");

    const stored = await client.query(
      `SELECT o.reference,
              (SELECT count(*)::int FROM quotes_priceoffer p
               WHERE p.order_id = o.id) AS offers,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes
       FROM orders_order o
       WHERE o.reference = ANY($1::text[])
       ORDER BY o.reference`,
      [[forgedReference, missingFileReference, consentReference]],
    );
    expect(stored.rows).toEqual(
      [forgedReference, missingFileReference, consentReference]
        .sort()
        .map((reference) => ({ reference, offers: 0, quotes: 0 })),
    );
  } finally {
    await client.end();
  }
});
