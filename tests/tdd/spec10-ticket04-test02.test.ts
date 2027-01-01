import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Confirmation requires a free Revision or settled fee and keeps a timely free Amendment after the cutoff", async () => {
  const state = readHarnessState();
  const sender = "104202";
  const lateSendAt = "2026-08-01T08:30:00Z";
  const timelySendAt = "2026-09-22T08:30:00Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const afterCutoffAt = "2026-10-24T12:00:00Z";
  const confirmAt = "2026-12-01T10:00:00Z";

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

  let updateId = 104202001;
  const sendUpdate = async (body: Record<string, unknown>, retryKey: string) => {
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

  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    await client.query(
      "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2)",
      [Number(sender), `مشتری ${sender}`],
    );
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [Number(sender)],
      )
    ).rows[0].id as number;
    const makeOrder = async (reference: string, sendAt: string) => {
      const orderId = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, offering, state,
              intake_completed, version)
           VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
           RETURNING id::int AS id`,
          [customerId, reference],
        )
      ).rows[0].id as number;
      const archiveId = (
        await client.query(
          `INSERT INTO orders_filereference
             (order_id, reference, purpose, available, version)
           VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
          [orderId, `archive-${reference}`],
        )
      ).rows[0].id as number;
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id,
            message_id, sent_at)
         VALUES ($1, $2, 2, $3, 746, $4)`,
        [orderId, archiveId, Number(sender), sendAt],
      );
      return orderId;
    };

    const freeOrderId = await makeOrder("revision-free-104202", timelySendAt);
    const freeSubmit = await sendUpdate(
      {
        kind: "callback",
        text: "revision:submit:revision-free-104202",
        revision_text: "درخواست رایگان به‌موقع",
      },
      "s10-04-t2-free-submit",
    );
    expect(freeSubmit.status).toBe(200);
    expect(freeSubmit.body.eligibility).toBe("free");
    const freeReference = freeSubmit.body.reference as string;

    await control("/__control/clock", { now: afterCutoffAt });
    const amended = await sendUpdate(
      {
        kind: "callback",
        text: "revision:amend:revision-free-104202:1",
        revision_text: "اصلاحیه پس از پایان مهلت رایگان",
      },
      "s10-04-t2-free-amend",
    );
    expect(amended.status).toBe(200);
    expect(amended.body.eligibility).toBe("free");
    expect(amended.body.fee).toBe(0);
    expect(amended.body.status).toBe("awaiting_confirmation");

    const paidOrderId = await makeOrder("revision-paid-104202", lateSendAt);
    const paidSubmit = await sendUpdate(
      {
        kind: "callback",
        text: "revision:submit:revision-paid-104202",
        revision_text: "درخواست پرداختی",
      },
      "s10-04-t2-paid-submit",
    );
    expect(paidSubmit.status).toBe(200);
    expect(paidSubmit.body.fee).toBe(350);
    const paidReference = paidSubmit.body.reference as string;

    const checkout = await sendUpdate(
      { kind: "callback", text: `pay:revision_fee:${paidReference}` },
      "s10-04-t2-paid-checkout",
    );
    expect(checkout.status).toBe(200);
    const payload = checkout.body.invoice.payload as string;
    const approved = await sendUpdate(
      {
        kind: "pre_checkout_query",
        id: "pre-revision-confirm-104202",
        currency: "XTR",
        total_amount: 350,
        invoice_payload: payload,
      },
      "s10-04-t2-paid-approval",
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });

    const manager = await createManagerSession("revision-t2-manager");
    const paidRevisionId = (
      await client.query(
        "SELECT id::int AS id FROM revisions_revision WHERE reference = $1",
        [paidReference],
      )
    ).rows[0].id as number;
    const freeRevisionId = (
      await client.query(
        "SELECT id::int AS id FROM revisions_revision WHERE reference = $1",
        [freeReference],
      )
    ).rows[0].id as number;
    const paidPath = `/admin/revisions/revision/${paidRevisionId}/confirm/`;
    const paidPage = await fetchAdminPage(state, paidPath, manager);
    expect(paidPage.status).toBe(200);
    const unpaid = await postAdminForm(state, paidPath, manager, paidPage, {
      expected_version: "1",
      correlation_key: "s10-04-t2-unpaid-confirm",
    });
    expect(unpaid.status).toBe(409);
    expect(unpaid.html).toContain("fee is not settled");
    expect(
      (
        await client.query(
          `SELECT r.status, r.confirmed_at, r.due_at,
                  o.revision_confirmed_at, o.revision_due_at
           FROM revisions_revision r JOIN orders_order o ON o.id = r.order_id
           WHERE r.id = $1`,
          [paidRevisionId],
        )
      ).rows,
    ).toEqual([
      {
        status: "awaiting_fee",
        confirmed_at: null,
        due_at: null,
        revision_confirmed_at: null,
        revision_due_at: null,
      },
    ]);

    const settled = await sendUpdate(
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 350,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-revision-t2-104202",
        provider_payment_charge_id: "provider-revision-t2-104202",
      },
      "s10-04-t2-paid-settle",
    );
    expect(settled.status).toBe(200);
    expect(settled.body.revision.status).toBe("awaiting_confirmation");

    await control("/__control/clock", { now: confirmAt });
    const paidConfirmed = await postAdminForm(state, paidPath, manager, paidPage, {
      expected_version: "1",
      correlation_key: "s10-04-t2-paid-confirm",
    });
    expect(paidConfirmed.status).toBe(302);

    const freePath = `/admin/revisions/revision/${freeRevisionId}/confirm/`;
    const freePage = await fetchAdminPage(state, freePath, manager);
    expect(freePage.status).toBe(200);
    const freeConfirmed = await postAdminForm(
      state,
      freePath,
      manager,
      freePage,
      {
        expected_version: "2",
        correlation_key: "s10-04-t2-free-confirm",
      },
    );
    expect(freeConfirmed.status).toBe(302);

    const rows = await client.query(
      `SELECT r.reference, r.status, r.eligibility, r.fee,
              r.confirmed_at, r.due_at
       FROM revisions_revision r
       WHERE r.id = ANY($1::bigint[]) ORDER BY r.id`,
      [[freeRevisionId, paidRevisionId]],
    );
    expect(rows.rows).toEqual([
      {
        reference: freeReference,
        status: "confirmed",
        eligibility: "free",
        fee: 0,
        confirmed_at: new Date(confirmAt),
        due_at: new Date("2026-12-05T10:00:00Z"),
      },
      {
        reference: paidReference,
        status: "confirmed",
        eligibility: "paid",
        fee: 350,
        confirmed_at: new Date(confirmAt),
        due_at: new Date("2026-12-05T10:00:00Z"),
      },
    ]);
    expect(freeOrderId).toBeTypeOf("number");
    expect(paidOrderId).toBeTypeOf("number");
  } finally {
    await client.end();
    await control("/__control/clock", { now: null });
  }
}, 60_000);
