import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision denies foreign Customers lapsed or uncertain membership and Orders without a confirmed original send", async () => {
  const state = readHarnessState();
  const owner = "101003";
  const foreign = "101004";
  const orderReference = "revision-denial-order-101003";
  const noSendReference = "revision-no-send-101003";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const cutoffAt = "2026-10-22T08:30:00Z";

  const control = async (method: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return response.json();
  };
  const setClock = async (now: string) => {
    const response = await fetch(
      `${state.telegramApiBaseUrl}/__control/clock`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ now }),
      },
    );
    expect(response.ok).toBe(true);
  };
  let updateId = 101003001;
  const sendUpdate = async (
    sender: string,
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(currentUpdateId),
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await setClock(cutoffAt);
  await control("PUT", {
    memberships: {
      [owner]: { status: "member" },
      [foreign]: { status: "member" },
    },
  });
  for (const sender of [owner, foreign]) {
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
  }

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const customerId = async (sender: string) =>
      (
        await client.query(
          "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
          [sender],
        )
      ).rows[0].id as number;
    const ownerId = await customerId(owner);
    const foreignId = await customerId(foreign);
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [ownerId, orderReference],
    );
    const orderId = order.rows[0].id as number;
    const archive = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [orderId, "revision-denial-archive-101003"],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 503, $4)`,
      [orderId, archive.rows[0].id, Number(owner), firstSendAt],
    );

    const noSend = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'بدون ارسال', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [ownerId, noSendReference],
    );
    const noSendId = noSend.rows[0].id as number;
    const noSendFile = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [noSendId, "revision-no-send-archive-101003"],
    );
    await client.query(
      `INSERT INTO orders_deliveryattempt
         (order_id, file_reference_id, version, recipient_telegram_id, status,
          failure_reason, outcome, created_at, updated_at)
       VALUES ($1, $2, 2, $3, 'uncertain', 'telegram_outcome_uncertain',
               '{"state":"uncertain"}'::jsonb, NOW(), NOW())`,
      [noSendId, noSendFile.rows[0].id, Number(owner)],
    );
    await client.query(
      `INSERT INTO orders_documentmirror
         (file_reference_id, work_id, channel_id, message_id)
       SELECT $1, id, '-100staff', 90 FROM outbox_outboxwork
       WHERE work_type = 'document_mirror' LIMIT 1`,
      [noSendFile.rows[0].id],
    ).catch(async () => {
      // No work row is required for the staff-copy denial scenario.
    });
    await client.query(
      `UPDATE orders_order SET accepted_at = '2026-09-01T00:00:00Z',
              due_at = '2026-09-02T00:00:00Z'
       WHERE id IN ($1, $2)`,
      [orderId, noSendId],
    );

    const foreignAttempt = await sendUpdate(
      foreign,
      { kind: "callback", text: `revision:start:${orderReference}` },
      "spec10-03-foreign",
    );
    expect(foreignAttempt.status).toBe(404);
    const foreignSubmit = await sendUpdate(
      foreign,
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "اصلاحیه",
      },
      "spec10-03-foreign-submit",
    );
    expect(foreignSubmit.status).toBe(404);

    await control("PUT", {
      memberships: {
        [owner]: { status: "left" },
        [foreign]: { status: "member" },
      },
    });
    const left = await sendUpdate(
      owner,
      { kind: "callback", text: `revision:start:${orderReference}` },
      "spec10-03-left",
    );
    expect(left.status).toBe(403);
    expect(left.body).toMatchObject({ reason: "channel_membership_required" });

    await control("PUT", {
      memberships: {
        [owner]: { mode: "timeout" },
        [foreign]: { status: "member" },
      },
    });
    const timeout = await sendUpdate(
      owner,
      { kind: "callback", text: `revision:start:${orderReference}` },
      "spec10-03-timeout",
    );
    expect(timeout.status).toBe(503);
    expect(timeout.body).toMatchObject({
      reason: "membership_check_unavailable",
    });

    await control("PUT", {
      memberships: {
        [owner]: { status: "member" },
        [foreign]: { status: "member" },
      },
    });
    const noSendHistory = await sendUpdate(owner, {
      kind: "callback",
      text: "view:order_history",
    });
    expect(noSendHistory.status).toBe(200);
    expect(
      (noSendHistory.body.buttons ?? []).some(
        (button: { action?: string }) =>
          button.action === `revision:start:${noSendReference}`,
      ),
    ).toBe(false);
    const noSendStart = await sendUpdate(
      owner,
      { kind: "callback", text: `revision:start:${noSendReference}` },
      "spec10-03-no-send",
    );
    expect(noSendStart.status).toBe(409);
    expect(noSendStart.body).toMatchObject({ reason: "revision_ineligible" });
    const noSendSubmit = await sendUpdate(
      owner,
      {
        kind: "callback",
        text: `revision:submit:${noSendReference}`,
        revision_text: "اصلاحیه",
      },
      "spec10-03-no-send-submit",
    );
    expect(noSendSubmit.status).toBe(409);
    expect(noSendSubmit.body).toMatchObject({ reason: "revision_ineligible" });

    const prompt = await sendUpdate(
      owner,
      { kind: "callback", text: `revision:start:${orderReference}` },
      "spec10-03-prompt",
    );
    expect(prompt.status).toBe(200);
    const submitted = await sendUpdate(
      owner,
      { kind: "message", text: "اصلاحیه متنی" },
      "spec10-03-submit",
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({
      eligibility: "free",
      fee: 0,
      submitted_at: cutoffAt,
    });

    const counts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM revisions_revision WHERE order_id = $1) AS owner_revisions,
         (SELECT count(*)::int FROM revisions_revision
          WHERE order_id IN ($2, $3)) AS denied_revisions,
         (SELECT count(*)::int FROM access_customer WHERE telegram_id = $4) AS foreign_customers`,
      [orderId, orderId, noSendId, foreignId],
    );
    expect(counts.rows).toEqual([
      { owner_revisions: 1, denied_revisions: 1, foreign_customers: 1 },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
