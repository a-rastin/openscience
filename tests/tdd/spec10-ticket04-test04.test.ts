import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Confirmation commits the reviewed version and exact 96-hour deadline shown in Tehran Solar Hijri time on dashboard and history", async () => {
  const state = readHarnessState();
  const sender = "104404";
  const orderReference = "revision-deadline-104404";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const confirmAt = "2027-01-01T10:00:00Z";
  const dueAt = "2027-01-05T10:00:00Z";
  const tehranDue = "۱۴۰۵/۱۰/۱۵ ۱۳:۳۰";
  const requestText = "متن محرمانه اصلاحیه ۱۰۴۴۰۴";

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

  let updateId = 104404001;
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
    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version, accepted_at, due_at)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2,
                 '2026-11-01T08:00:00Z', '2026-11-05T08:00:00Z')
         RETURNING id::int AS id`,
        [customerId, orderReference],
      )
    ).rows[0].id as number;
    const archiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
        [orderId, `archive-${orderReference}`],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 748, $4)`,
      [orderId, archiveId, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: requestText,
      },
      "s10-04-t4-submit",
    );
    expect(submitted.status).toBe(200);
    const reference = submitted.body.reference as string;
    const revisionId = (
      await client.query(
        "SELECT id::int AS id FROM revisions_revision WHERE reference = $1",
        [reference],
      )
    ).rows[0].id as number;
    const manager = await createManagerSession("revision-deadline-manager-104404");
    const confirmPath = `/admin/revisions/revision/${revisionId}/confirm/`;
    const confirmPage = await fetchAdminPage(state, confirmPath, manager);
    expect(confirmPage.status).toBe(200);

    await control("/__control/clock", { now: confirmAt });
    const confirmed = await postAdminForm(
      state,
      confirmPath,
      manager,
      confirmPage,
      {
        expected_version: "1",
        correlation_key: "s10-04-t4-confirm",
      },
    );
    expect(confirmed.status).toBe(302);

    const stored = await client.query(
      `SELECT r.status, r.version, r.request_text, r.confirmed_at, r.due_at,
              o.revision_confirmed_at, o.revision_due_at, o.accepted_at, o.due_at AS order_due_at
       FROM revisions_revision r JOIN orders_order o ON o.id = r.order_id
       WHERE r.id = $1`,
      [revisionId],
    );
    expect(stored.rows).toEqual([
      {
        status: "confirmed",
        version: 1,
        request_text: requestText,
        confirmed_at: new Date(confirmAt),
        due_at: new Date(dueAt),
        revision_confirmed_at: new Date(confirmAt),
        revision_due_at: new Date(dueAt),
        accepted_at: new Date("2026-11-01T08:00:00Z"),
        order_due_at: new Date("2026-11-05T08:00:00Z"),
      },
    ]);

    const audit = await client.query(
      `SELECT manager_id, target_type, target_id, operation, before, after
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["s10-04-t4-confirm"],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      target_type: "revision",
      target_id: String(revisionId),
      operation: "confirm_revision",
      before: { version: 1, status: "awaiting_confirmation" },
      after: {
        version: 1,
        status: "confirmed",
        confirmed_at: "2027-01-01T10:00:00+00:00",
        due_at: "2027-01-05T10:00:00+00:00",
      },
    });
    const serialized = JSON.stringify({
      before: audit.rows[0].before,
      after: audit.rows[0].after,
    });
    expect(serialized).not.toContain(requestText);

    const change = await fetchAdminPage(
      state,
      `/admin/revisions/revision/${revisionId}/change/`,
      manager,
    );
    expect(change.status).toBe(200);
    expect(change.html).toContain(tehranDue);
    expect(change.html).toContain("Revision deadline");
    const confirmAgain = await fetchAdminPage(state, confirmPath, manager);
    expect(confirmAgain.html).toContain(tehranDue);

    const history = await sendUpdate(
      { kind: "callback", text: "view:order_history" },
      "s10-04-t4-history",
    );
    expect(history.status).toBe(200);
    expect(history.body.message).toContain("مهلت اصلاحیه");
    expect(history.body.message).toContain(tehranDue);
  } finally {
    await client.end();
    await control("/__control/clock", { now: null });
  }
}, 60_000);
