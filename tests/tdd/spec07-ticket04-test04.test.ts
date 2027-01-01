import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Link opening, Deposit settlement, top-up, paid Revision and redelivery add no Referral Rewards", async () => {
  const state = readHarnessState();
  const inviterId = "974701";
  const invitedId = "974702";
  const persian = /[\u0600-\u06FF]/;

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

  const sendUpdate = async (
    sender: string,
    body: Record<string, unknown>,
    updateId?: number,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
        ...(updateId === undefined ? {} : { update_id: updateId }),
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
      memberships: {
        [inviterId]: { status: "member" },
        [invitedId]: { status: "member" },
      },
    });
    for (const sender of [inviterId, invitedId]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const idFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const inviterCustomerId = await idFor(inviterId);
    const invitedCustomerId = await idFor(invitedId);

    const assertNoRewards = async () => {
      const counts = await client.query(
        `SELECT (SELECT count(*)::int FROM referrals_reward
                 WHERE inviter_id = $1) AS reward_count,
                (SELECT count(*)::int FROM wallet_walletgrant
                 WHERE customer_id = $1) AS grant_count,
                (SELECT count(*)::int FROM wallet_walletledgerentry
                 WHERE customer_id = $1) AS ledger_count,
                (SELECT count(*)::int FROM referrals_invitation
                 WHERE inviter_id = $1) AS invited_count`,
        [inviterCustomerId],
      );
      expect(counts.rows).toEqual([
        {
          reward_count: 0,
          grant_count: 0,
          ledger_count: 0,
          invited_count: 1,
        },
      ]);
      const statistics = await sendUpdate(inviterId, {
        kind: "callback",
        text: "view:statistics",
      });
      expect(statistics.status).toBe(200);
      expect(statistics.body).toMatchObject({
        view: "statistics",
        invited_customer_count: 1,
        rewards: 0,
      });
      expect(statistics.body.message).toMatch(persian);
      const wallet = await sendUpdate(inviterId, {
        kind: "callback",
        text: "view:wallet",
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.balance).toEqual({
        available: 0,
        allocated: 0,
      });
    };

    const invitations = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:invitations",
    });
    expect(invitations.status).toBe(200);
    const token = new URL(
      invitations.body.link as string,
    ).searchParams.get("start") as string;
    const entered = await sendUpdate(invitedId, {
      kind: "message",
      text: `/start ${token}`,
    });
    expect(entered.status).toBe(200);
    expect(entered.body).toMatchObject({ view: "menu" });
    await assertNoRewards();

    const orderRef = "opaque-order-974702";
    const archiveRef = "archive-974702";
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed)
       VALUES ($1, $2, 'پروپوزال', 'پژوهشگر', 'thesis_proposal',
               'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [invitedCustomerId, orderRef],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id],
    );
    const archiveBytes = Buffer.from("PK\x03\x04referral-archive-974702");
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const archivePath = join(state.privateDocumentRoot, archiveRef);
    writeFileSync(archivePath, archiveBytes);
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum, size)
       VALUES ($1, $2, 'archive', TRUE, $3, $4, $5)`,
      [
        orderId,
        archiveRef,
        archivePath,
        createHash("sha256").update(archiveBytes).digest("hex"),
        archiveBytes.length,
      ],
    );

    const depositStarted = await sendUpdate(invitedId, {
      kind: "callback",
      text: `pay:deposit:${orderRef}`,
    });
    expect(depositStarted.status).toBe(200);
    const depositPayload = depositStarted.body.invoice.payload as string;
    const depositApproved = await sendUpdate(invitedId, {
      kind: "pre_checkout_query",
      id: "pre-974702-deposit",
      currency: "XTR",
      total_amount: 425,
      invoice_payload: depositPayload,
    });
    expect(depositApproved.body).toEqual({ ok: true });
    const depositSettled = await sendUpdate(
      invitedId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: depositPayload,
        telegram_payment_charge_id: "charge-974702-deposit",
        provider_payment_charge_id: "provider-974702-deposit",
      },
      9747021,
      "deposit-974702",
    );
    expect(depositSettled.status).toBe(200);
    expect(depositSettled.body).toMatchObject({ view: "order_detail" });
    await assertNoRewards();

    const topUpStarted = await sendUpdate(invitedId, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(topUpStarted.status).toBe(200);
    const topUpPayload = topUpStarted.body.invoice.payload as string;
    const topUpApproved = await sendUpdate(invitedId, {
      kind: "pre_checkout_query",
      id: "pre-974702-topup",
      currency: "XTR",
      total_amount: 100,
      invoice_payload: topUpPayload,
    });
    expect(topUpApproved.body).toEqual({ ok: true });
    const topUpSettled = await sendUpdate(
      invitedId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: topUpPayload,
        telegram_payment_charge_id: "charge-974702-topup",
        provider_payment_charge_id: "provider-974702-topup",
      },
      9747022,
      "topup-974702",
    );
    expect(topUpSettled.status).toBe(200);
    expect(topUpSettled.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });
    await assertNoRewards();

    await client.query(
      "UPDATE orders_order SET state = 'delivered' WHERE id = $1",
      [orderId],
    );
    const revisionRef = "revision-974702";
    await client.query(
      `INSERT INTO revisions_revision (order_id, reference, fee, status)
       VALUES ($1, $2, 100, 'awaiting_fee')`,
      [orderId, revisionRef],
    );
    const revisionStarted = await sendUpdate(invitedId, {
      kind: "callback",
      text: `pay:revision_fee:${revisionRef}`,
    });
    expect(revisionStarted.status).toBe(200);
    const revisionPayload = revisionStarted.body.invoice.payload as string;
    const revisionApproved = await sendUpdate(invitedId, {
      kind: "pre_checkout_query",
      id: "pre-974702-revision",
      currency: "XTR",
      total_amount: 100,
      invoice_payload: revisionPayload,
    });
    expect(revisionApproved.body).toEqual({ ok: true });
    const revisionSettled = await sendUpdate(
      invitedId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: revisionPayload,
        telegram_payment_charge_id: "charge-974702-revision",
        provider_payment_charge_id: "provider-974702-revision",
      },
      9747023,
      "revision-974702",
    );
    expect(revisionSettled.status).toBe(200);
    expect(revisionSettled.body).toMatchObject({
      view: "revision_fee",
      revision: {
        reference: revisionRef,
        status: "awaiting_confirmation",
      },
    });
    await assertNoRewards();

    const queueDelivery = async (effectKey: string) => {
      const work = await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload,
            attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('file_release', 'pending', $1, 1, $2::jsonb, 0, NOW(), '', NOW())
         RETURNING id::int AS id`,
        [
          effectKey,
          JSON.stringify({
            order_reference: orderRef,
            telegram_id: Number(invitedId),
            document_reference: archiveRef,
          }),
        ],
      );
      const workId = work.rows[0].id as number;
      const worker = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(worker.code, worker.stderr).toBe(0);
    };
    await queueDelivery("delivery-fixture-974702");
    let telegram = await control("GET");
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0]).toMatchObject({ chatId: invitedId });
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(archiveBytes);
    await assertNoRewards();
    await queueDelivery("redelivery-fixture-974702");
    telegram = await control("GET");
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toHaveLength(2);
    expect(telegram.documentUploads[1]).toMatchObject({ chatId: invitedId });
    expect(
      Buffer.from(telegram.documentUploads[1].contentBase64, "base64"),
    ).toEqual(archiveBytes);
    await assertNoRewards();
  } finally {
    await client.end();
  }
}, 45_000);
