import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Free and paid Revisions preserve Order, Quote, installments, reward and evidence history and never start another free month", async () => {
  const state = readHarnessState();
  const sender = "105005";
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  let updateId = 105005000;
  try {
    const inviterId = (
      await client.query(
        "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2) RETURNING id::int AS id",
        [105006, "دعوت‌کننده"],
      )
    ).rows[0].id as number;
    const customerId = (
      await client.query(
        "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2) RETURNING id::int AS id",
        [Number(sender), `مشتری ${sender}`],
      )
    ).rows[0].id as number;
    await control("PUT", {
      memberships: { [sender]: { status: "member" } },
      mode: "success",
      messageDate: "2026-10-03T10:00:00Z",
    });
    const update = async (body: Record<string, unknown>, retryKey?: string) => {
      const currentUpdateId = updateId++;
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": sender,
          "X-Telegram-Update-Id": String(currentUpdateId),
          "Idempotency-Key": retryKey ?? `history-${currentUpdateId}`,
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

    const seedOrder = async (suffix: string, sentAt: string) => {
      const reference = `revision-history-${suffix}-${sender}`;
      const orderId = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, offering, state,
              intake_completed, version, accepted_at, due_at)
           VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2,
                   '2026-08-25T08:00:00Z', '2026-08-29T08:00:00Z')
           RETURNING id::int AS id`,
          [customerId, reference],
        )
      ).rows[0].id as number;
      const quoteId = (
        await client.query(
          `INSERT INTO quotes_quote (order_id, option, total, duration)
           VALUES ($1, 'standard', 400, 4) RETURNING id::int AS id`,
          [orderId],
        )
      ).rows[0].id as number;
      const depositId = (
        await client.query(
          `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
           VALUES ($1, 'deposit', 200, 'paid') RETURNING id::int AS id`,
          [quoteId],
        )
      ).rows[0].id as number;
      const finalId = (
        await client.query(
          `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
           VALUES ($1, 'final_payment', 200, 'paid') RETURNING id::int AS id`,
          [quoteId],
        )
      ).rows[0].id as number;
      const archiveId = (
        await client.query(
          `INSERT INTO orders_filereference
             (order_id, reference, purpose, available, version)
           VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
          [orderId, `original-${reference}`],
        )
      ).rows[0].id as number;
      const sendId = (
        await client.query(
          `INSERT INTO orders_deliverysend
             (order_id, file_reference_id, version, recipient_telegram_id, message_id, sent_at)
           VALUES ($1, $2, 2, $3, 801, $4) RETURNING id::int AS id`,
          [orderId, archiveId, Number(sender), sentAt],
        )
      ).rows[0].id as number;
      return { reference, orderId, quoteId, depositId, finalId, archiveId, sendId };
    };

    const free = await seedOrder("free", "2026-09-20T08:30:00Z");
    const rewardId = (
      await client.query(
        `INSERT INTO referrals_reward (inviter_id, order_id, obligation_id, credits, created_at)
         VALUES ($1, $2, $3, 100, '2026-09-20T09:00:00Z') RETURNING id::int AS id`,
        [inviterId, free.orderId, free.finalId],
      )
    ).rows[0].id as number;
    const freeSubmit = await update({
      kind: "callback",
      text: `revision:submit:${free.reference}`,
      revision_text: "درخواست رایگان",
    });
    expect(freeSubmit.status).toBe(200);
    expect(freeSubmit.body.eligibility).toBe("free");
    const freeRevision = await client.query(
      `UPDATE revisions_revision SET status = 'confirmed', confirmed_at = '2026-10-02T10:00:00Z',
              due_at = '2026-10-06T10:00:00Z'
       WHERE order_id = $1 RETURNING id::int AS id`,
      [free.orderId],
    );
    const freeRevisionId = freeRevision.rows[0].id as number;
    await client.query(
      `INSERT INTO revisions_revisionversion (revision_id, version, request_text, document_reference, submitted_at, created_at)
       VALUES ($1, 1, 'درخواست رایگان', '', '2026-10-01T12:00:00Z', '2026-10-01T12:00:00Z')`,
      [freeRevisionId],
    );
    await client.query(
      `UPDATE orders_order SET revision_confirmed_at = '2026-10-02T10:00:00Z',
              revision_due_at = '2026-10-06T10:00:00Z' WHERE id = $1`,
      [free.orderId],
    );

    const seedRevisionArchive = async (
      order: { orderId: number; reference: string },
      revisionId: number,
      version: number,
      content: Buffer,
      label: string,
    ) => {
      const archiveReference = `revised-${label}-${order.reference}`;
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version, revision_id)
         VALUES ($1, $2, 'archive', TRUE, $3, $4)`,
        [order.orderId, archiveReference, version, revisionId],
      );
      const payload = JSON.stringify({
        order_reference: order.reference,
        telegram_id: Number(sender),
        document_reference: archiveReference,
      });
      await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('file_release', 'completed', $1, $3, $2::jsonb, 0, 0,
                 '2026-10-03T09:00:00Z', '', '2026-10-03T09:00:00Z')`,
        [`release:${order.reference}:v${version}`, payload, version],
      );
      await client.query(
        `UPDATE revisions_revision SET status = 'delivered' WHERE id = $1`,
        [revisionId],
      );
      await client.query(
        `UPDATE orders_order SET version = $1 WHERE id = $2`,
        [version, order.orderId],
      );
      const revisedId = (
        await client.query(
          "SELECT id::int AS id FROM orders_filereference WHERE reference = $1",
          [archiveReference],
        )
      ).rows[0].id as number;
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id, message_id, sent_at)
         VALUES ($1, $2, $3, $4, 910, '2026-10-03T10:00:00Z')`,
        [order.orderId, revisedId, version, Number(sender)],
      );
      return revisedId;
    };
    await seedRevisionArchive(
      free,
      freeRevisionId,
      3,
      Buffer.from("PK\x03\x04free-revised"),
      "free",
    );

    const rewardAfter = await client.query(
      "SELECT inviter_id::int AS inviter_id, order_id::int AS order_id, obligation_id::int AS obligation_id, credits FROM referrals_reward WHERE id = $1",
      [rewardId],
    );
    expect(rewardAfter.rows).toEqual([
      {
        inviter_id: inviterId,
        order_id: free.orderId,
        obligation_id: free.finalId,
        credits: 100,
      },
    ]);
    const quoteAfter = await client.query(
      "SELECT option, total, duration FROM quotes_quote WHERE id = $1",
      [free.quoteId],
    );
    expect(quoteAfter.rows).toEqual([
      { option: "standard", total: 400, duration: 4 },
    ]);
    const obligationsAfter = await client.query(
      "SELECT kind, amount, status FROM payments_paymentobligation WHERE quote_id = $1 ORDER BY kind",
      [free.quoteId],
    );
    expect(obligationsAfter.rows).toEqual([
      { kind: "deposit", amount: 200, status: "paid" },
      { kind: "final_payment", amount: 200, status: "paid" },
    ]);
    const originalSendAfter = await client.query(
      "SELECT message_id, sent_at FROM orders_deliverysend WHERE id = $1",
      [free.sendId],
    );
    expect(originalSendAfter.rows).toEqual([
      {
        message_id: "801",
        sent_at: new Date("2026-09-20T08:30:00Z"),
      },
    ]);
    const freeRevisionAfter = await client.query(
      "SELECT eligibility, fee, status, submitted_at FROM revisions_revision WHERE id = $1",
      [freeRevisionId],
    );
    expect(freeRevisionAfter.rows[0]).toEqual({
      eligibility: "free",
      fee: 0,
      status: "delivered",
      submitted_at: new Date("2026-10-01T12:00:00Z"),
    });

    await control("PUT", { clock: "2026-10-05T12:00:00Z" });
    const freeSecond = await update({
      kind: "callback",
      text: `revision:submit:${free.reference}`,
      revision_text: "درخواست دوم در ماه اصلی",
    });
    expect(freeSecond.status).toBe(200);
    expect(freeSecond.body.eligibility).toBe("paid");
    expect(freeSecond.body.fee).toBe(350);
    expect(freeSecond.body.status).toBe("awaiting_fee");

    const paid = await seedOrder("paid", "2026-08-01T08:30:00Z");
    await control("PUT", { clock: "2026-09-10T12:00:00Z" });
    const paidSubmit = await update({
      kind: "callback",
      text: `revision:submit:${paid.reference}`,
      revision_text: "درخواست پرداختی",
    });
    expect(paidSubmit.status).toBe(200);
    expect(paidSubmit.body.eligibility).toBe("paid");
    expect(paidSubmit.body.fee).toBe(350);
    const paidRevisionId = (
      await client.query(
        `UPDATE revisions_revision SET status = 'confirmed',
                fee_settled_at = '2026-09-12T10:00:00Z',
                confirmed_at = '2026-09-12T10:00:00Z',
                due_at = '2026-09-16T10:00:00Z'
         WHERE order_id = $1 RETURNING id::int AS id`,
        [paid.orderId],
      )
    ).rows[0].id as number;
    await seedRevisionArchive(
      paid,
      paidRevisionId,
      3,
      Buffer.from("PK\x03\x04paid-revised"),
      "paid",
    );
    const paidRevisionAfter = await client.query(
      "SELECT eligibility, fee, status, submitted_at FROM revisions_revision WHERE id = $1",
      [paidRevisionId],
    );
    expect(paidRevisionAfter.rows[0]).toEqual({
      eligibility: "paid",
      fee: 350,
      status: "delivered",
      submitted_at: new Date("2026-09-10T12:00:00Z"),
    });
    const paidObligations = await client.query(
      "SELECT kind, amount, status FROM payments_paymentobligation WHERE quote_id = $1 ORDER BY kind",
      [paid.quoteId],
    );
    expect(paidObligations.rows).toEqual([
      { kind: "deposit", amount: 200, status: "paid" },
      { kind: "final_payment", amount: 200, status: "paid" },
    ]);

    await control("PUT", { clock: "2026-09-25T12:00:00Z" });
    const paidSecond = await update({
      kind: "callback",
      text: `revision:submit:${paid.reference}`,
      revision_text: "درخواست پس از تحویل نسخه اصلاحی",
    });
    expect(paidSecond.status).toBe(200);
    expect(paidSecond.body.eligibility).toBe("paid");
    expect(paidSecond.body.fee).toBe(350);
    expect(paidSecond.body.status).toBe("awaiting_fee");
  } finally {
    await client.end();
  }
}, 90_000);
