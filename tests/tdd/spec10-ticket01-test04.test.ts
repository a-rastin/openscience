import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision adds one Solar Hijri month at the Tehran wall time and keeps redelivery from moving the cutoff", async () => {
  const state = readHarnessState();
  const senderId = "101005";
  const firstOrderReference = "revision-calendar-first-101005";
  const secondOrderReference = "revision-calendar-second-101005";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const redeliveryAt = "2026-09-25T10:00:00Z";
  const cutoffAt = "2026-10-22T08:30:00Z";
  const oneSecondLater = "2026-10-22T08:30:01Z";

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

  let updateId = 101005001;
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    expect(response.headers.get("X-Telegram-Update-Status")).toBe("completed");
    return { status: response.status, body: await response.json() };
  };

  await setClock("2026-09-22T09:00:00Z");
  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "spec10-04-start"))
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
    const seedOrder = async (reference: string, withRedelivery: boolean) => {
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
         VALUES ($1, $2, 2, $3, 505, $4)`,
        [orderId, archive.rows[0].id, Number(senderId), firstSendAt],
      );
      if (withRedelivery) {
        await client.query(
          `INSERT INTO orders_deliverysend
             (order_id, file_reference_id, version, recipient_telegram_id,
              message_id, sent_at)
           VALUES ($1, $2, 2, $3, 506, $4)`,
          [orderId, archive.rows[0].id, Number(senderId), redeliveryAt],
        );
      }
      return orderId;
    };
    const firstOrderId = await seedOrder(firstOrderReference, true);
    const secondOrderId = await seedOrder(secondOrderReference, false);

    await setClock(cutoffAt);
    expect(
      (
        await sendUpdate(
          {
            kind: "callback",
            text: `revision:start:${firstOrderReference}`,
          },
          "spec10-04-first-prompt",
        )
      ).status,
    ).toBe(200);
    const free = await sendUpdate(
      { kind: "message", text: "اصلاحیه در لحظه پایان مهلت" },
      "spec10-04-first-submit",
    );
    expect(free.status, JSON.stringify(free.body)).toBe(200);
    expect(free.body).toMatchObject({
      eligibility: "free",
      fee: 0,
      next_action: "await_confirmation",
      revision: { status: "awaiting_confirmation" },
    });
    expect(new Date(free.body.submitted_at).toISOString()).toBe(
      "2026-10-22T08:30:00.000Z",
    );

    await setClock(oneSecondLater);
    expect(
      (
        await sendUpdate(
          {
            kind: "callback",
            text: `revision:start:${secondOrderReference}`,
          },
          "spec10-04-second-prompt",
        )
      ).status,
    ).toBe(200);
    const paid = await sendUpdate(
      { kind: "message", text: "اصلاحیه یک ثانیه بعد" },
      "spec10-04-second-submit",
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body).toMatchObject({
      eligibility: "paid",
      fee: 350,
      next_action: `pay:revision_fee:${paid.body.reference}`,
      revision: { status: "awaiting_fee" },
    });
    expect(new Date(paid.body.submitted_at).toISOString()).toBe(
      "2026-10-22T08:30:01.000Z",
    );

    const rows = await client.query(
      `SELECT order_id::int AS order_id, eligibility, fee, status,
              submitted_at
       FROM revisions_revision
       WHERE order_id IN ($1, $2)
       ORDER BY order_id`,
      [firstOrderId, secondOrderId],
    );
    expect(rows.rows).toEqual([
      {
        order_id: firstOrderId,
        eligibility: "free",
        fee: 0,
        status: "awaiting_confirmation",
        submitted_at: new Date(cutoffAt),
      },
      {
        order_id: secondOrderId,
        eligibility: "paid",
        fee: 350,
        status: "awaiting_fee",
        submitted_at: new Date(oneSecondLater),
      },
    ]);
    const claims = await client.query(
      `SELECT order_id::int AS order_id, count(*)::int AS count
       FROM revisions_revision
       WHERE eligibility = 'free' AND order_id IN ($1, $2)
       GROUP BY order_id`,
      [firstOrderId, secondOrderId],
    );
    expect(claims.rows).toEqual([{ order_id: firstOrderId, count: 1 }]);
  } finally {
    await client.end();
  }
}, 60_000);
