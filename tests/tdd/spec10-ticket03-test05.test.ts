import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Confirmed and delivered Revisions reject amendments including stale bot actions while preserving content and deadline", async () => {
  const state = readHarnessState();
  const sender = "103006";
  const orderReference = "revision-locked-103006";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const amendAt = "2026-10-02T12:00:00Z";
  const confirmedAt = "2026-10-03T10:00:00Z";
  const dueAt = "2026-10-07T10:00:00Z";
  const staleAt = "2026-10-04T12:00:00Z";

  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
  };
  await control("/__control", {
    memberships: { [sender]: { status: "member" } },
  });
  await control("/__control/clock", { now: submitAt });

  let updateId = 103006001;
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const current = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(current),
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        update_id: current,
        display_name: `مشتری ${sender}`,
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
    expect(
      (await sendUpdate({ kind: "message", text: "/start" }, "s10-03-t5-start"))
        .status,
    ).toBe(200);
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      )
    ).rows[0].id as number;
    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, orderReference],
      )
    ).rows[0].id as number;
    const archiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
        [orderId, `archive-${orderReference}`],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 705, $4)`,
      [orderId, archiveId, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "نسخه اول",
      },
      "s10-03-t5-submit",
    );
    expect(submitted.status).toBe(200);
    const reference = submitted.body.reference as string;

    await control("/__control/clock", { now: amendAt });
    const amended = await sendUpdate(
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:1`,
        revision_text: "نسخه نهایی قبل از تأیید",
      },
      "s10-03-t5-amend",
    );
    expect(amended.status).toBe(200);
    expect(amended.body.version).toBe(2);

    const stalePrompt = await sendUpdate(
      { kind: "callback", text: `revision:amend:${orderReference}:2` },
      "s10-03-t5-prompt",
    );
    expect(stalePrompt.status).toBe(200);

    await client.query(
      `UPDATE revisions_revision SET status = 'confirmed'
       WHERE reference = $1`,
      [reference],
    );
    await client.query(
      `UPDATE orders_order SET revision_confirmed_at = $1,
              revision_due_at = $2 WHERE id = $3`,
      [confirmedAt, dueAt, orderId],
    );

    await control("/__control/clock", { now: staleAt });
    const staleMessage = await sendUpdate(
      { kind: "message", text: "اصلاحیه پس از تأیید" },
      "s10-03-t5-message",
    );
    expect(staleMessage.status).toBe(409);
    expect(staleMessage.body.reason).toBe("revision_locked");

    for (const [index, text] of [
      ["direct", `revision:amend:${orderReference}:2`],
      ["stale", `revision:amend:${orderReference}:1`],
    ] as const) {
      const response = await sendUpdate(
        {
          kind: "callback",
          text,
          revision_text: `اقدام ${index}`,
        },
        `s10-03-t5-${index}`,
      );
      expect(response.status).toBe(409);
      expect(response.body.reason).toBe("revision_locked");
    }
    const stalePromptAfter = await sendUpdate(
      { kind: "callback", text: `revision:amend:${orderReference}:1` },
      "s10-03-t5-stale-prompt",
    );
    expect(stalePromptAfter.status).toBe(409);
    expect(stalePromptAfter.body.reason).toBe("revision_locked");

    const locked = await client.query(
      `SELECT r.version, r.request_text, r.status,
              o.revision_confirmed_at, o.revision_due_at,
              (SELECT count(*)::int FROM revisions_revisionversion v
               WHERE v.revision_id = r.id) AS versions
       FROM revisions_revision r JOIN orders_order o ON o.id = r.order_id
       WHERE r.reference = $1`,
      [reference],
    );
    expect(locked.rows).toEqual([
      {
        version: 2,
        request_text: "نسخه نهایی قبل از تأیید",
        status: "confirmed",
        revision_confirmed_at: new Date(confirmedAt),
        revision_due_at: new Date(dueAt),
        versions: 2,
      },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
