import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
  postAdminMultipart,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";
import { validArchive } from "./spec09-ticket03-fixtures";

test("Notice receipt and checkout approval alone never release bytes while Stars and Wallet settlements each queue one release for the registered original archive and revised archives reopen nothing", async () => {
  const state = readHarnessState();
  const senderId = "990404";
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
    });
    expect(control.status).toBe(200);
    const update = async (
      body: Record<string, unknown>,
      updateId?: number,
      retryKey?: string,
    ) => {
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": senderId,
          ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
        },
        body: JSON.stringify({
          display_name: `مشتری ${senderId}`,
          chat_type: "private",
          ...body,
          ...(updateId === undefined ? {} : { update_id: updateId }),
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    expect((await update({ kind: "message", text: "/start" })).status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const inviter = await client.query(
      `INSERT INTO access_customer
         (telegram_id, display_name, created_at, wallet_version)
       VALUES (990405, 'دعوت‌کننده ۹۹۰۴۰۵', NOW(), 0)
       RETURNING id::int AS id`,
    );
    const inviterId = inviter.rows[0].id as number;
    await client.query(
      `INSERT INTO referrals_invitation (inviter_id, invited_id, created_at)
       VALUES ($1, $2, NOW())`,
      [inviterId, customerId],
    );

    const seedOrder = async (reference: string, total: number, deposit: number) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Settlement order 990404', 'Researcher 990404',
                 'paper', 'accepted', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      const orderId = order.rows[0].id as number;
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', $2, 4)
         RETURNING id::int AS id`,
        [orderId, total],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', $2, 'paid'), ($1, 'final_payment', $3, 'unpaid')`,
        [quote.rows[0].id, deposit, total - deposit],
      );
      return orderId;
    };

    const session = await createManagerSession("ready-manager-990404");
    const uploadAndReady = async (
      orderId: number,
      reference: string,
      suffix: string,
    ) => {
      const archivePath = `/admin/orders/order/${orderId}/archive/`;
      const archivePage = await fetchAdminPage(state, archivePath, session);
      const uploaded = await postAdminMultipart(
        state,
        archivePath,
        session,
        archivePage,
        { expected_version: "1", correlation_key: `archive-${suffix}-990404` },
        { field: "archive", name: "delivery.zip", content: validArchive("paper") },
      );
      expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
      const archive = (
        await client.query(
          `SELECT id::int AS id, reference, version
           FROM orders_filereference
           WHERE order_id = $1 AND purpose = 'archive' AND revision_id IS NULL`,
          [orderId],
        )
      ).rows[0];
      const readyPath = `/admin/orders/order/${orderId}/ready/`;
      const readyPage = await fetchAdminPage(state, readyPath, session);
      const ready = await postAdminForm(state, readyPath, session, readyPage, {
        expected_version: "2",
        correlation_key: `ready-${suffix}-990404`,
      });
      expect(ready.status, ready.html.slice(0, 500)).toBe(302);
      return archive as { id: number; reference: string; version: number };
    };

    const starsReference = "settle-stars-990404";
    const starsOrderId = await seedOrder(starsReference, 800, 400);
    const starsArchive = await uploadAndReady(
      starsOrderId,
      starsReference,
      "stars",
    );
    const notice = (
      await client.query(
        `SELECT id::int AS id FROM outbox_outboxwork
         WHERE work_type = 'notification'
           AND payload->>'order_reference' = $1`,
        [starsReference],
      )
    ).rows[0].id as number;
    const noticeWorker = await runOutbox(["worker", "--work-id", String(notice)]);
    expect(noticeWorker.code, noticeWorker.stderr).toBe(0);
    let telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.messages).toHaveLength(1);
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toEqual([]);
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS count FROM outbox_outboxwork
           WHERE work_type = 'file_release'
             AND payload->>'order_reference' = $1`,
          [starsReference],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);

    const checkout = await update(
      { kind: "callback", text: `pay:final_payment:${starsReference}` },
      9904041,
      "final-stars-990404",
    );
    expect(checkout.status).toBe(200);
    const payload = checkout.body.invoice.payload as string;
    const approved = await update(
      {
        kind: "pre_checkout_query",
        id: "pre-stars-990404",
        currency: "XTR",
        total_amount: 400,
        invoice_payload: payload,
      },
      9904042,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });
    const afterApproval = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT revision_confirmed_at FROM orders_order WHERE id = $1) AS revision_confirmed_at,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS releases,
         (SELECT count(*)::int FROM payments_paymentreceipt
          WHERE customer_id = $3) AS receipts`,
      [starsOrderId, starsReference, customerId],
    );
    expect(afterApproval.rows).toEqual([
      {
        state: "ready_for_final_payment",
        revision_confirmed_at: null,
        releases: 0,
        receipts: 0,
      },
    ]);
    telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.documents).toEqual([]);

    const starsEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 400,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-stars-990404",
      provider_payment_charge_id: "provider-stars-990404",
    };
    const settled = await update(starsEvidence, 9904043, "settle-stars-990404");
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ view: "order_detail" });
    const replay = await update(starsEvidence, 9904044, "replay-stars-990404");
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ view: "order_detail" });
    const starsEffects = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS releases,
         (SELECT effect_key FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS effect_key,
         (SELECT target_version FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS target_version,
         (SELECT payload->>'document_reference' FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS document_reference,
         (SELECT count(*)::int FROM referrals_reward
          WHERE order_id = $1) AS rewards`,
      [starsOrderId, starsReference],
    );
    expect(starsEffects.rows[0]).toMatchObject({
      state: "paid_awaiting_delivery",
      releases: 1,
      effect_key: `release:${starsReference}:v2`,
      target_version: 2,
      document_reference: starsArchive.reference,
      rewards: 1,
    });

    const walletReference = "settle-wallet-990404";
    const walletOrderId = await seedOrder(walletReference, 400, 200);
    const walletArchive = await uploadAndReady(
      walletOrderId,
      walletReference,
      "wallet",
    );
    const walletGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 200, '[]'::jsonb, NOW())
       RETURNING id::int AS id`,
      [customerId, `credit-wallet-990404`],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 200, NOW())`,
      [customerId, walletGrant.rows[0].id],
    );
    const walletCheckout = await update(
      { kind: "callback", text: `pay:final_payment:${walletReference}` },
      9904045,
    );
    expect(walletCheckout.status).toBe(200);
    expect(walletCheckout.body).toMatchObject({ view: "order_detail" });
    expect(walletCheckout.body.invoice).toBeUndefined();
    const replayWallet = await update(
      { kind: "callback", text: `pay:final_payment:${walletReference}` },
      9904046,
    );
    expect(replayWallet.status).toBe(200);
    const walletEffects = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS releases,
         (SELECT effect_key FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS effect_key,
         (SELECT target_version FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS target_version,
         (SELECT payload->>'document_reference' FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $2) AS document_reference,
         (SELECT count(*)::int FROM referrals_reward) AS rewards`,
      [walletOrderId, walletReference],
    );
    expect(walletEffects.rows[0]).toMatchObject({
      state: "paid_awaiting_delivery",
      releases: 1,
      effect_key: `release:${walletReference}:v2`,
      target_version: 2,
      document_reference: walletArchive.reference,
      rewards: 2,
    });

    const revision = await client.query(
      `INSERT INTO revisions_revision (order_id, reference, fee, status)
       VALUES ($1, 'revision-revised-990404', 0, 'confirmed')
       RETURNING id::int AS id`,
      [starsOrderId],
    );
    const revisedUpload = await postAdminMultipart(
      state,
      `/admin/orders/order/${starsOrderId}/archive/`,
      session,
      await fetchAdminPage(
        state,
        `/admin/orders/order/${starsOrderId}/archive/`,
        session,
      ),
      {
        expected_version: "2",
        correlation_key: "revised-archive-990404",
        revision_id: String(revision.rows[0].id),
      },
      { field: "archive", name: "revision.zip", content: validArchive("paper") },
    );
    expect(revisedUpload.status, revisedUpload.html.slice(0, 500)).toBe(302);
    const reopenedCheckout = await update(
      { kind: "callback", text: `pay:final_payment:${starsReference}` },
      9904047,
    );
    expect(reopenedCheckout.status).toBe(200);
    expect(reopenedCheckout.body).toMatchObject({ view: "order_detail" });
    expect(reopenedCheckout.body.invoice).toBeUndefined();
    const readinessAgain = await postAdminForm(
      state,
      `/admin/orders/order/${starsOrderId}/ready/`,
      session,
      await fetchAdminPage(
        state,
        `/admin/orders/order/${starsOrderId}/ready/`,
        session,
      ),
      { expected_version: "3", correlation_key: "reopen-ready-990404" },
    );
    expect(readinessAgain.status).toBe(409);
    const afterRevision = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT version FROM orders_order WHERE id = $1) AS version,
         (SELECT count(*)::int FROM payments_paymentattempt pa
          JOIN payments_paymentobligation ob ON ob.id = pa.obligation_id
          JOIN quotes_quote q ON q.id = ob.quote_id
          WHERE q.order_id = $1 AND pa.purpose = 'final_payment') AS attempts,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $3) AS releases,
         (SELECT payload->>'document_reference' FROM outbox_outboxwork
          WHERE work_type = 'file_release'
            AND payload->>'order_reference' = $3) AS release_document,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'notification'
            AND payload->>'order_reference' = $3) AS notices,
         (SELECT count(*)::int FROM referrals_reward
          WHERE order_id = $1) AS rewards,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $4) AS reopen_audits`,
      [
        starsOrderId,
        customerId,
        starsReference,
        "reopen-ready-990404",
      ],
    );
    expect(afterRevision.rows[0]).toMatchObject({
      state: "paid_awaiting_delivery",
      version: 3,
      attempts: 1,
      releases: 1,
      release_document: starsArchive.reference,
      notices: 1,
      rewards: 1,
      reopen_audits: 0,
    });
  } finally {
    await client.end();
  }
}, 120_000);
