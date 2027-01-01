import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent Revision amendments accept one version, return a conflict with the latest, and keep retries consistent", async () => {
  const state = readHarnessState();
  const sender = "103005";
  const orderReference = "revision-amend-race-103005";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const raceAt = "2026-10-02T12:00:00Z";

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

  let updateId = 103005001;
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const current = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(current),
        "Idempotency-Key": retryKey,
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
      (await sendUpdate({ kind: "message", text: "/start" }, "s10-03-t4-start"))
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
       VALUES ($1, $2, 2, $3, 704, $4)`,
      [orderId, archiveId, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "نسخه پایه",
      },
      "s10-03-t4-submit",
    );
    expect(submitted.status).toBe(200);
    const reference = submitted.body.reference as string;

    await control("/__control/clock", { now: raceAt });
    const bodyA = {
      kind: "callback",
      text: `revision:amend:${orderReference}:1`,
      revision_text: "نسخه الف",
    };
    const bodyB = {
      kind: "callback",
      text: `revision:amend:${orderReference}:1`,
      revision_text: "نسخه ب",
    };
    const [first, second] = await Promise.all([
      sendUpdate(bodyA, "s10-03-t4-race-a"),
      sendUpdate(bodyB, "s10-03-t4-race-b"),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 200 ? second : first;
    const winningBody = first.status === 200 ? bodyA : bodyB;
    const winningRetryKey = first.status === 200 ? "s10-03-t4-race-a" : "s10-03-t4-race-b";
    const winningText = first.status === 200 ? "نسخه الف" : "نسخه ب";
    expect(winner.body.version).toBe(2);
    expect(loser.body).toMatchObject({
      reason: "revision_version_conflict",
      revision: {
        reference,
        order_reference: orderReference,
        version: 2,
        request_text: winningText,
        document_reference: "",
      },
    });

    const replay = await sendUpdate(winningBody, winningRetryKey);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(winner.body);

    const changed = await sendUpdate(
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:1`,
        revision_text: "محتوای متفاوت",
      },
      winningRetryKey,
    );
    expect(changed.status).toBe(409);
    expect(changed.body.reason).toBe("retry_key_conflict");

    const rows = await client.query(
      `SELECT r.version, r.request_text,
              (SELECT count(*)::int FROM revisions_revisionversion v
               WHERE v.revision_id = r.id) AS versions
       FROM revisions_revision r WHERE r.reference = $1`,
      [reference],
    );
    expect(rows.rows).toEqual([
      { version: 2, request_text: winningText, versions: 2 },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
