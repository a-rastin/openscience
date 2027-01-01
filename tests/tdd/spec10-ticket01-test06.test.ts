import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing revision submissions commits one open request and at most one free claim while replay is idempotent and changed input conflicts", async () => {
  const state = readHarnessState();
  const senderId = "101007";
  const timelyReference = "revision-race-timely-101007";
  const lateReference = "revision-race-late-101007";
  const firstSendAt = "2026-11-25T12:00:00Z";
  const cutoffAt = "2026-12-25T12:00:00Z";
  const lateAt = "2026-12-25T12:00:01Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
    }),
  });
  expect(control.ok).toBe(true);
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
  await setClock(cutoffAt);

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
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "spec10-07-start"))
      .status,
  ).toBe(200);

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [senderId],
      )
    ).rows[0].id as number;
    const seedOrder = async (reference: string) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      const orderId = order.rows[0].id as number;
      const archive = await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2)
         RETURNING id::int AS id`,
        [orderId, `archive-${reference}`],
      );
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id,
            message_id, sent_at)
         VALUES ($1, $2, 2, $3, 508, $4)`,
        [orderId, archive.rows[0].id, Number(senderId), firstSendAt],
      );
      return orderId;
    };
    const timelyOrderId = await seedOrder(timelyReference);

    const firstInput = {
      kind: "callback",
      text: `revision:submit:${timelyReference}`,
      revision_text: "اصلاحیه هم‌زمان الف",
    };
    const secondInput = {
      kind: "callback",
      text: `revision:submit:${timelyReference}`,
      revision_text: "اصلاحیه هم‌زمان ب",
    };
    const raced = await Promise.all([
      sendUpdate(firstInput, "spec10-07-race-a"),
      sendUpdate(secondInput, "spec10-07-race-b"),
    ]);
    const statuses = raced.map((item) => item.status).sort();
    expect(statuses).toEqual([200, 409]);
    const winner = raced.find((item) => item.status === 200)!;
    const loser = raced.find((item) => item.status === 409)!;
    expect(loser.body).toMatchObject({ reason: "revision_already_open" });
    expect(winner.body).toMatchObject({
      eligibility: "free",
      fee: 0,
      next_action: "await_confirmation",
    });

    const timelyState = await client.query(
      `SELECT count(*)::int AS revisions,
              count(*) FILTER (WHERE eligibility = 'free')::int AS free_claims
       FROM revisions_revision WHERE order_id = $1`,
      [timelyOrderId],
    );
    expect(timelyState.rows).toEqual([{ revisions: 1, free_claims: 1 }]);

    const replay = await sendUpdate(
      winner === raced[0] ? firstInput : secondInput,
      winner === raced[0] ? "spec10-07-race-a" : "spec10-07-race-b",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(winner.body);
    const changed = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${timelyReference}`,
        revision_text: "محتوای متفاوت با همان کلید",
      },
      winner === raced[0] ? "spec10-07-race-a" : "spec10-07-race-b",
    );
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ reason: "retry_key_conflict" });
    const afterReplay = await client.query(
      `SELECT count(*)::int AS revisions,
              count(*) FILTER (WHERE eligibility = 'free')::int AS free_claims
       FROM revisions_revision WHERE order_id = $1`,
      [timelyOrderId],
    );
    expect(afterReplay.rows).toEqual([{ revisions: 1, free_claims: 1 }]);

    const secondRequest = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${timelyReference}`,
        revision_text: "درخواست دوم",
      },
      "spec10-07-second-request",
    );
    expect(secondRequest.status).toBe(409);
    expect(secondRequest.body).toMatchObject({
      reason: "revision_already_open",
    });

    const lateOrderId = await seedOrder(lateReference);
    await setClock(lateAt);
    const late = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${lateReference}`,
        revision_text: "اصلاحیه دیر",
      },
      "spec10-07-late",
    );
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({
      eligibility: "paid",
      fee: 350,
      next_action: `pay:revision_fee:${late.body.reference}`,
    });
    const lateState = await client.query(
      `SELECT count(*)::int AS revisions,
              count(*) FILTER (WHERE eligibility = 'free' OR fee = 0)::int AS free_claims
       FROM revisions_revision WHERE order_id = $1`,
      [lateOrderId],
    );
    expect(lateState.rows).toEqual([{ revisions: 1, free_claims: 0 }]);

    const blockedWhileAwaitingFee = await sendUpdate(
      {
        kind: "callback",
        text: `revision:start:${lateReference}`,
      },
      "spec10-07-blocked",
    );
    expect(blockedWhileAwaitingFee.status).toBe(409);
    expect(blockedWhileAwaitingFee.body).toMatchObject({
      reason: "revision_already_open",
    });
  } finally {
    await client.end();
  }
}, 60_000);
