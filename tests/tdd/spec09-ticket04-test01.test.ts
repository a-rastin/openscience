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

test("Original readiness denies payment and release before marking and rejects unavailable archives, stale versions and unauthorized actions without changing the Order", async () => {
  const state = readHarnessState();
  const senderId = "990401";
  const reference = "readiness-order-990401";
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
    });
    expect(control.status).toBe(200);

    const update = async (body: Record<string, unknown>) => {
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": senderId,
        },
        body: JSON.stringify({
          display_name: `مشتری ${senderId}`,
          chat_type: "private",
          ...body,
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

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'Original readiness 990401', 'Researcher 990401',
               'paper', 'accepted', TRUE, 1)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 400, 4)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'unpaid')`,
      [quote.rows[0].id],
    );

    const beforeReady = await update({
      kind: "callback",
      text: `pay:final_payment:${reference}`,
    });
    expect(beforeReady.status).toBe(409);
    expect(beforeReady.body).toMatchObject({
      reason: "checkout_unavailable",
      action: "open_order_detail",
    });
    const attemptsBefore = await client.query(
      "SELECT count(*)::int AS count FROM payments_paymentattempt WHERE customer_id = $1",
      [customerId],
    );
    expect(attemptsBefore.rows).toEqual([{ count: 0 }]);

    const session = await createManagerSession("ready-manager-990401");
    const archivePath = `/admin/orders/order/${orderId}/archive/`;
    const archivePage = await fetchAdminPage(state, archivePath, session);
    expect(archivePage.status).toBe(200);
    const uploaded = await postAdminMultipart(
      state,
      archivePath,
      session,
      archivePage,
      { expected_version: "1", correlation_key: "prepare-archive-990401" },
      { field: "archive", name: "delivery.zip", content: validArchive("paper") },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const archiveRow = await client.query(
      `SELECT id::int AS id, reference, version, available
       FROM orders_filereference
       WHERE order_id = $1 AND purpose = 'archive' AND revision_id IS NULL`,
      [orderId],
    );
    const archive = archiveRow.rows[0];

    const release = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload,
          attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('file_release', 'pending', $1, 2, $2::jsonb, 0, NOW(), '', NOW())
       RETURNING id::int AS id`,
      [
        `release:${reference}:v2`,
        JSON.stringify({
          order_reference: reference,
          telegram_id: Number(senderId),
          document_reference: archive.reference,
        }),
      ],
    );
    const worker = await runOutbox([
      "worker",
      "--work-id",
      String(release.rows[0].id),
    ]);
    expect(worker.code, worker.stderr).toBe(0);
    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.documents).toEqual([]);
    const releaseWork = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [release.rows[0].id],
    );
    expect(releaseWork.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_ineligible" },
    });

    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    expect((await fetchAdminPage(state, readyPath)).status).toBe(302);
    const staff = "ready-staff-990401";
    const staffSession = await createManagerSession(staff);
    await client.query(
      "UPDATE auth_user SET is_superuser = FALSE WHERE username = $1",
      [staff],
    );
    expect((await fetchAdminPage(state, readyPath, staffSession)).status).toBe(
      403,
    );
    const managerPage = await fetchAdminPage(state, readyPath, session);
    expect(managerPage.status).toBe(200);
    for (const field of ["expected_version", "correlation_key"]) {
      expect(managerPage.html).toContain(`name="${field}"`);
    }
    const denied = await postAdminForm(
      state,
      readyPath,
      staffSession,
      managerPage,
      { expected_version: "2", correlation_key: "ready-unauthorized-990401" },
    );
    expect(denied.status).toBe(403);

    const stale = await postAdminForm(state, readyPath, session, managerPage, {
      expected_version: "1",
      correlation_key: "ready-stale-990401",
    });
    expect(stale.status).toBe(409);
    expect(stale.html).toContain("Latest version is 2");
    const afterStale = await client.query(
      `SELECT state, version FROM orders_order WHERE id = $1`,
      [orderId],
    );
    expect(afterStale.rows).toEqual([
      { state: "accepted", version: 2 },
    ]);

    const unavailable = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, 'ready-unavailable-990401', 'Unavailable archive 990401',
               '', 'paper', 'accepted', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId],
    );
    const unavailableId = unavailable.rows[0].id as number;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, 'archive-unavailable-990401', 'archive', FALSE, 2)`,
      [unavailableId],
    );
    const unavailablePath = `/admin/orders/order/${unavailableId}/ready/`;
    const unavailablePage = await fetchAdminPage(state, unavailablePath, session);
    expect(unavailablePage.status).toBe(200);
    const rejectedUnavailable = await postAdminForm(
      state,
      unavailablePath,
      session,
      unavailablePage,
      {
        expected_version: "2",
        correlation_key: "ready-unavailable-key-990401",
      },
    );
    expect(rejectedUnavailable.status).toBe(409);

    const rejectedState = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS main_state,
         (SELECT version FROM orders_order WHERE id = $1) AS main_version,
         (SELECT state FROM orders_order WHERE id = $2) AS unavailable_state,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key IN ($3, $4, $5)) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'notification'
            AND payload->>'order_reference' IN ($6, $7)) AS notices`,
      [
        orderId,
        unavailableId,
        "ready-unauthorized-990401",
        "ready-stale-990401",
        "ready-unavailable-key-990401",
        reference,
        "ready-unavailable-990401",
      ],
    );
    expect(rejectedState.rows).toEqual([
      {
        main_state: "accepted",
        main_version: 2,
        unavailable_state: "accepted",
        audits: 0,
        notices: 0,
      },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
