import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A declined Wallet-funded Deposit restores each grant's credit once, keeps the original spends and completes without a Telegram refund", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const update = async (sender: string, body: Record<string, unknown>) => {
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": sender,
        },
        body: JSON.stringify({
          display_name: `Customer ${sender}`,
          chat_type: "private",
          ...body,
        }),
      });
      return { status: response.status, body: await response.json() };
    };

    const control = async () => {
      const response = await fetch(`${state.telegramApiBaseUrl}/__control`);
      expect(response.status).toBe(200);
      return response.json() as Promise<{ refunds: unknown[] }>;
    };

    const sender = "980501";
    expect(
      (await update(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;

    await client.query(
      `UPDATE catalog_rate
       SET base_price = 850
       WHERE offering_id = (SELECT id FROM catalog_offering WHERE key = 'thesis')`,
    );

    const reference = "decline-wallet-funded";
    const inserted = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'Wallet funded thesis', 'Researcher', 'thesis', 'awaiting_deposit', TRUE)
       RETURNING id`,
      [customerId, reference],
    );
    const orderId = inserted.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 850, 21) RETURNING id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount)
       VALUES ($1, 'deposit', 425), ($1, 'final_payment', 425)`,
      [quote.rows[0].id],
    );

    const thesisGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '["thesis"]'::jsonb, '2026-12-01T09:00:00Z')
       RETURNING id::int AS id`,
      [customerId, `discount:thesis-${sender}`],
    );
    const unrestrictedGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 325, '[]'::jsonb, '2026-12-01T10:00:00Z')
       RETURNING id::int AS id`,
      [customerId, `discount:shop-${sender}`],
    );
    for (const [grantId, amount] of [
      [thesisGrant.rows[0].id, 100],
      [unrestrictedGrant.rows[0].id, 325],
    ] as const) {
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, '2026-12-01T09:00:00Z')`,
        [customerId, grantId, amount],
      );
    }

    const started = await update(sender, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    const orderAfterSettlement = await client.query(
      `SELECT state FROM orders_order WHERE id = $1`,
      [orderId],
    );
    expect(orderAfterSettlement.rows[0].state).toBe("awaiting_review");

    const allocations = await client.query(
      `SELECT wa.id::int AS id, wa.grant_id::int AS grant_id, wa.amount
       FROM wallet_walletallocation wa
       JOIN payments_paymentattempt pa ON pa.reference = wa.attempt_reference
       JOIN payments_paymentobligation po ON po.id = pa.obligation_id
       JOIN quotes_quote q ON q.id = po.quote_id
       WHERE q.order_id = $1 AND wa.status = 'spent'
       ORDER BY wa.id`,
      [orderId],
    );
    expect(allocations.rows).toHaveLength(2);
    expect(
      Object.fromEntries(
        allocations.rows.map((row) => [row.grant_id, row.amount]),
      ),
    ).toEqual({
      [thesisGrant.rows[0].id]: 100,
      [unrestrictedGrant.rows[0].id]: 325,
    });
    const allocationByGrant = Object.fromEntries(
      allocations.rows.map((row) => [row.grant_id, row]),
    );
    const originalEntries = await client.query(
      `SELECT id::int AS id, grant_id::int AS grant_id,
              allocation_id::int AS allocation_id, amount
       FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(originalEntries.rows).toHaveLength(4);
    expect(
      originalEntries.rows.filter((row) => row.amount < 0),
    ).toEqual([
      {
        id: expect.any(Number),
        grant_id: thesisGrant.rows[0].id,
        allocation_id: allocationByGrant[thesisGrant.rows[0].id].id,
        amount: -100,
      },
      {
        id: expect.any(Number),
        grant_id: unrestrictedGrant.rows[0].id,
        allocation_id: allocationByGrant[unrestrictedGrant.rows[0].id].id,
        amount: -325,
      },
    ]);

    const session = await createManagerSession("wallet-refund-manager-980501");
    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const declined = await postAdminForm(state, declinePath, session, declinePage, {
      expected_version: "1",
      correlation_key: "decline-wallet-funded-980501",
    });
    expect(declined.status).toBe(302);

    const work = await client.query(
      `SELECT id::int AS id FROM outbox_outboxwork
       WHERE work_type = 'refund' AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(work.rows).toHaveLength(1);
    const workId = work.rows[0].id as number;
    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);

    const reversedEntries = await client.query(
      `SELECT amount, grant_id::int AS grant_id,
              allocation_id::int AS allocation_id
       FROM wallet_walletledgerentry
       WHERE customer_id = $1 AND id > $2 ORDER BY id`,
      [customerId, originalEntries.rows[3].id],
    );
    expect(reversedEntries.rows).toEqual([
      {
        amount: 100,
        grant_id: thesisGrant.rows[0].id,
        allocation_id: allocationByGrant[thesisGrant.rows[0].id].id,
      },
      {
        amount: 325,
        grant_id: unrestrictedGrant.rows[0].id,
        allocation_id: allocationByGrant[unrestrictedGrant.rows[0].id].id,
      },
    ]);
    const preservedEntries = await client.query(
      `SELECT id::int AS id, grant_id::int AS grant_id,
              allocation_id::int AS allocation_id, amount
       FROM wallet_walletledgerentry
       WHERE customer_id = $1 AND id <= $2 ORDER BY id`,
      [customerId, originalEntries.rows[3].id],
    );
    expect(preservedEntries.rows).toEqual(originalEntries.rows);

    const portions = await client.query(
      `SELECT portion_key, status, amount, evidence
       FROM outbox_refundportion
       WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(portions.rows).toHaveLength(2);
    for (const row of portions.rows) {
      const allocation = allocations.rows.find(
        (candidate) => `allocation:${candidate.id}` === row.portion_key,
      );
      expect(allocation).toBeDefined();
      expect(row).toMatchObject({
        portion_key: `allocation:${allocation.id}`,
        status: "completed",
        amount: allocation.amount,
      });
      expect(row.evidence).toMatchObject({
        state: "succeeded",
        source: "wallet_allocation",
        ledger_entry_id: expect.any(Number),
      });
      const entryId = row.evidence.ledger_entry_id as number;
      expect(entryId).toBeGreaterThan(originalEntries.rows[3].id);
    }

    const completedWork = await client.query(
      `SELECT status, outcome, completed_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(completedWork.rows[0].status).toBe("completed");
    expect(completedWork.rows[0].outcome).toMatchObject({ state: "succeeded" });
    expect(completedWork.rows[0].completed_at).not.toBeNull();
    expect((await control()).refunds).toEqual([]);

    const obligation = await client.query(
      `SELECT po.status FROM payments_paymentobligation po
       JOIN quotes_quote q ON q.id = po.quote_id
       WHERE q.order_id = $1 AND po.kind = 'deposit'`,
      [orderId],
    );
    expect(obligation.rows[0].status).toBe("refunded");

    const wallet = await update(sender, { kind: "message", text: "/wallet" });
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 425, allocated: 0 },
    });

    const proposalReservation = await runOutbox([
      "wallet-reserve",
      "--payload",
      JSON.stringify({
        telegram_id: sender,
        attempt_reference: "wallet-refund-proposal-980501",
        kind: "deposit",
        offering: "thesis_proposal",
        amount_due: 425,
      }),
    ]);
    expect(proposalReservation.code, proposalReservation.stderr).toBe(0);
    expect(JSON.parse(proposalReservation.stdout)).toMatchObject({
      credit_applied: 325,
      stars_due: 100,
    });
    const release = await runOutbox([
      "wallet-release",
      "--payload",
      JSON.stringify({
        telegram_id: sender,
        attempt_reference: "wallet-refund-proposal-980501",
      }),
    ]);
    expect(release.code, release.stderr).toBe(0);

    const detail = await update(sender, {
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.message).toContain("وضعیت: ردشده");
    expect(detail.body.message).toContain("بازپرداخت: تکمیل‌شده");
    expect(detail.body.message).toContain("425");
    const history = await update(sender, {
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(history.body.message).toContain("بازپرداخت: تکمیل‌شده");

    const workDetail = await fetchAdminPage(
      state,
      `/admin/outbox/outboxwork/${workId}/change/`,
      session,
    );
    expect(workDetail.status).toBe(200);
    expect(workDetail.html).toContain("restored");
    expect(workDetail.html).toContain("100");
    expect(workDetail.html).toContain("325");
    expect(workDetail.html).toContain("ledger_entry_id");
  } finally {
    await client.end();
  }
}, 30_000);
