import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A declined Stars-only Deposit refunds the original payer after membership loss once with confirmation evidence", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const sender = "980601";
    const chargeId = "charge-stars-only-980601";
    const reference = "decline-stars-only-980601";
    const fixedNow = "2027-01-01T15:00:00Z";

    const update = async (body: Record<string, unknown>) => {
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
    const control = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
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
      expect(response.status).toBe(200);
    };
    const controlState = async () =>
      (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();

    await control({});
    expect((await update({ kind: "message", text: "/start" })).status).toBe(
      200,
    );
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'Stars-only thesis', 'Researcher', 'thesis', 'awaiting_deposit', TRUE)
       RETURNING id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 850, 21) RETURNING id`,
      [orderId],
    );
    const obligation = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount)
       VALUES ($1, 'deposit', 425), ($1, 'final_payment', 425)
       RETURNING id, kind`,
      [quote.rows[0].id],
    );
    const depositObligationId = (
      obligation.rows as Array<{ id: number; kind: string }>
    ).find((row) => row.kind === "deposit")!.id;

    const started = await update({
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    const payment = {
      currency: "XTR",
      total_amount: 425,
      invoice_payload: started.body.invoice.payload,
    };
    const approved = await update({
      kind: "pre_checkout_query",
      id: `pre-${sender}`,
      ...payment,
    });
    expect(approved).toEqual({ status: 200, body: { ok: true } });
    const settled = await update({
      kind: "successful_payment",
      telegram_payment_charge_id: chargeId,
      ...payment,
    });
    expect(settled.status).toBe(200);
    const receipt = await client.query(
      `SELECT id::int AS id FROM payments_paymentreceipt
       WHERE telegram_payment_charge_id = $1`,
      [chargeId],
    );
    expect(receipt.rows).toHaveLength(1);

    await control({ memberships: { [sender]: { status: "left" } } });
    await setClock(fixedNow);

    const session = await createManagerSession("stars-refund-manager-980601");
    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    expect(declinePage.status).toBe(200);
    const declined = await postAdminForm(
      state,
      declinePath,
      session,
      declinePage,
      {
        expected_version: "1",
        correlation_key: "decline-stars-only-980601",
      },
    );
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

    let telegram = await controlState();
    expect(telegram.refunds).toEqual([
      { userId: sender, telegramPaymentChargeId: chargeId },
    ]);
    const portions = await client.query(
      `SELECT portion_key, amount, status, evidence
       FROM outbox_refundportion WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(portions.rows).toEqual([
      {
        portion_key: `receipt:${receipt.rows[0].id}`,
        amount: 425,
        status: "completed",
        evidence: expect.objectContaining({
          state: "succeeded",
          source: "telegram_receipt",
          telegram_payment_charge_id: chargeId,
          amount: 425,
          confirmation: expect.objectContaining({
            method: "refund_star_payment",
            response: expect.anything(),
          }),
        }),
      },
    ]);
    const completedRow = await client.query(
      `SELECT status, completed_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(completedRow.rows[0].status).toBe("completed");
    const completedAt = completedRow.rows[0].completed_at;
    expect(completedAt).not.toBeNull();
    const refundedObligation = await client.query(
      "SELECT status FROM payments_paymentobligation WHERE id = $1",
      [depositObligationId],
    );
    expect(refundedObligation.rows[0].status).toBe("refunded");

    await setClock("2027-01-01T16:00:00Z");
    const replay = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(replay.code, replay.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toEqual([
      { userId: sender, telegramPaymentChargeId: chargeId },
    ]);
    const afterReplay = await client.query(
      `SELECT completed_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(afterReplay.rows[0].completed_at).toEqual(completedAt);

    const workPage = await fetchAdminPage(
      state,
      `/admin/outbox/outboxwork/${workId}/change/`,
      session,
    );
    expect(workPage.status).toBe(200);
    expect(workPage.html).toContain(chargeId);
    expect(workPage.html).toContain("completed");
    expect(workPage.html).toContain("refund_star_payment");
    const orderPage = await fetchAdminPage(
      state,
      `/admin/orders/order/${orderId}/change/`,
      session,
    );
    expect(orderPage.status).toBe(200);
    expect(orderPage.html).toContain("425");
    expect(orderPage.html).toContain(chargeId);
    expect(orderPage.html).toContain("completed");

    await control({ memberships: { [sender]: { status: "member" } } });
    const detail = await update({
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.message).toContain("وضعیت: ردشده");
    expect(detail.body.message).toContain("بازپرداخت: تکمیل‌شده");
    expect(detail.body.message).toContain("425");
  } finally {
    await client.end();
  }
}, 30_000);
