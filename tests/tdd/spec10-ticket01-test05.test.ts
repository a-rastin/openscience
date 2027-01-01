import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision charges the offering fee for late or previously claimed requests while leaving Orders and Quotes intact", async () => {
  const state = readHarnessState();
  const senderId = "101006";
  const oldSendAt = "2026-09-22T08:30:00Z";
  const recentSendAt = "2026-11-25T12:00:00Z";
  const submittedAt = "2026-12-01T12:00:00Z";
  const fees: Record<string, number> = {
    thesis_proposal: 100,
    research_proposal: 100,
    proposal_editing: 100,
    thesis: 350,
    thesis_editing: 350,
    paper: 350,
  };

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
    }),
  });
  expect(control.ok).toBe(true);
  const clock = await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now: submittedAt }),
  });
  expect(clock.ok).toBe(true);

  let updateId = 101006001;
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

  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "spec10-05-start"))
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
    const seedOrder = async (
      reference: string,
      offering: string,
      sendAt: string,
    ) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'عنوان سفارش', 'پژوهشگر', $3, 'delivered', TRUE, 3)
         RETURNING id::int AS id`,
        [customerId, reference, offering],
      );
      const orderId = order.rows[0].id as number;
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 900, 3)
         RETURNING id::int AS id`,
        [orderId],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 450, 'paid'),
                ($1, 'final_payment', 450, 'paid')`,
        [quote.rows[0].id],
      );
      const archive = await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 3)
         RETURNING id::int AS id`,
        [orderId, `archive-${reference}`],
      );
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id,
            message_id, sent_at)
         VALUES ($1, $2, 3, $3, 507, $4)`,
        [orderId, archive.rows[0].id, Number(senderId), sendAt],
      );
      return orderId;
    };

    for (const [offering, expectedFee] of Object.entries(fees)) {
      const reference = `revision-fee-${offering}-101006`;
      const orderId = await seedOrder(reference, offering, oldSendAt);
      const submitted = await sendUpdate(
        {
          kind: "callback",
          text: `revision:submit:${reference}`,
          revision_text: `اصلاحیه ${offering}`,
        },
        `spec10-05-late-${offering}`,
      );
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
      expect(submitted.body).toMatchObject({
        eligibility: "paid",
        fee: expectedFee,
        next_action: `pay:revision_fee:${submitted.body.reference}`,
        revision: {
          eligibility: "paid",
          fee: expectedFee,
          status: "awaiting_fee",
          next_action: `pay:revision_fee:${submitted.body.reference}`,
        },
      });
      const revision = await client.query(
        `SELECT fee, status, eligibility FROM revisions_revision
         WHERE order_id = $1`,
        [orderId],
      );
      expect(revision.rows).toEqual([
        { fee: expectedFee, status: "awaiting_fee", eligibility: "paid" },
      ]);
      const freeClaims = await client.query(
        `SELECT count(*)::int AS count FROM revisions_revision
         WHERE order_id = $1 AND (eligibility = 'free' OR fee = 0)`,
        [orderId],
      );
      expect(freeClaims.rows[0].count).toBe(0);
      const intact = await client.query(
        `SELECT o.state, o.version, o.title, q.option, q.total, q.duration
         FROM orders_order o JOIN quotes_quote q ON q.order_id = o.id
         WHERE o.id = $1`,
        [orderId],
      );
      expect(intact.rows).toEqual([
        {
          state: "delivered",
          version: 3,
          title: "عنوان سفارش",
          option: "rush",
          total: 900,
          duration: 3,
        },
      ]);
    }

    const freeReference = "revision-fee-free-timely-101006";
    const freeOrderId = await seedOrder(
      freeReference,
      "paper",
      recentSendAt,
    );
    const free = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${freeReference}`,
        revision_text: "اصلاحیه به‌موقع",
      },
      "spec10-05-free",
    );
    expect(free.status, JSON.stringify(free.body)).toBe(200);
    expect(free.body).toMatchObject({
      eligibility: "free",
      fee: 0,
      next_action: "await_confirmation",
      revision: { status: "awaiting_confirmation" },
    });
    const freeClaims = await client.query(
      `SELECT count(*)::int AS count FROM revisions_revision
       WHERE order_id = $1 AND eligibility = 'free'`,
      [freeOrderId],
    );
    expect(freeClaims.rows[0].count).toBe(1);

    const claimedReference = "revision-fee-claimed-101006";
    const claimedOrderId = await seedOrder(
      claimedReference,
      "thesis",
      recentSendAt,
    );
    await client.query(
      `INSERT INTO revisions_revision
         (order_id, reference, fee, status, version, submitted_at)
       VALUES ($1, $2, 0, 'delivered', 1, $3)`,
      [claimedOrderId, "previous-free-revision-101006", recentSendAt],
    );
    const claimed = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${claimedReference}`,
        revision_text: "اصلاحیه دوم",
      },
      "spec10-05-claimed",
    );
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body).toMatchObject({
      eligibility: "paid",
      fee: 350,
      next_action: `pay:revision_fee:${claimed.body.reference}`,
      revision: { status: "awaiting_fee", fee: 350 },
    });
    const claimedRows = await client.query(
      `SELECT reference, eligibility, fee, status
       FROM revisions_revision WHERE order_id = $1 ORDER BY id`,
      [claimedOrderId],
    );
    expect(claimedRows.rows).toEqual([
      {
        reference: "previous-free-revision-101006",
        eligibility: "paid",
        fee: 0,
        status: "delivered",
      },
      {
        reference: claimed.body.reference,
        eligibility: "paid",
        fee: 350,
        status: "awaiting_fee",
      },
    ]);
  } finally {
    await client.end();
  }
}, 90_000);
