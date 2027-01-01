import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Replaying confirmation and racing two Managers records one transition and preserves deadlines", async () => {
  const state = readHarnessState();
  const sender = "104505";
  const orderReference = "revision-replay-104505";
  const firstSendAt = "2026-09-20T08:30:00Z";
  const submitAt = "2026-12-01T12:00:00Z";
  const confirmAt = "2027-01-01T10:00:00Z";
  const dueAt = "2027-01-05T10:00:00Z";
  const oldConfirmedAt = "2026-10-01T09:00:00Z";
  const oldDueAt = "2026-10-05T09:00:00Z";
  const acceptedAt = "2026-08-25T08:00:00Z";
  const acceptanceDueAt = "2026-08-29T08:00:00Z";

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

  let updateId = 104505001;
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
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2, $3, $4)
         RETURNING id::int AS id`,
        [customerId, orderReference, acceptedAt, acceptanceDueAt],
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
       VALUES ($1, $2, 2, $3, 749, $4)`,
      [orderId, archiveId, Number(sender), firstSendAt],
    );
    await client.query(
      `INSERT INTO revisions_revision
         (order_id, reference, fee, status, eligibility, version, submitted_at,
          confirmed_at, due_at, request_text)
       VALUES ($1, $2, 0, 'delivered', 'free', 1, '2026-09-25T12:00:00Z',
               $3, $4, 'اصلاحیه پیشین تحویل‌شده')`,
      [orderId, "rev-earlier-104505", oldConfirmedAt, oldDueAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "اصلاحیه تازه برای تأیید",
      },
      "s10-04-t5-submit",
    );
    expect(submitted.status).toBe(200);
    const reference = submitted.body.reference as string;
    const revisionId = (
      await client.query(
        "SELECT id::int AS id FROM revisions_revision WHERE reference = $1",
        [reference],
      )
    ).rows[0].id as number;
    await client.query(
      `UPDATE revisions_revision
       SET status = 'awaiting_confirmation', fee_settled_at = $1
       WHERE id = $2`,
      [submitAt, revisionId],
    );

    const managerA = await createManagerSession("revision-t5-manager-a");
    const managerB = await createManagerSession("revision-t5-manager-b");
    const confirmPath = `/admin/revisions/revision/${revisionId}/confirm/`;
    const pageA = await fetchAdminPage(state, confirmPath, managerA);
    const pageB = await fetchAdminPage(state, confirmPath, managerB);
    expect(pageA.status).toBe(200);
    expect(pageB.status).toBe(200);

    await control("/__control/clock", { now: confirmAt });
    const [first, second] = await Promise.all([
      postAdminForm(state, confirmPath, managerA, pageA, {
        expected_version: "1",
        correlation_key: "s10-04-t5-confirm-a",
      }),
      postAdminForm(state, confirmPath, managerB, pageB, {
        expected_version: "1",
        correlation_key: "s10-04-t5-confirm-b",
      }),
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([302, 409]);

    const replay = await postAdminForm(state, confirmPath, managerA, pageA, {
      expected_version: "1",
      correlation_key: "s10-04-t5-confirm-a",
    });
    expect([302, 409]).toContain(replay.status);

    const stored = await client.query(
      `SELECT r.status, r.version, r.request_text, r.confirmed_at, r.due_at,
              o.revision_confirmed_at, o.revision_due_at, o.accepted_at,
              o.due_at AS acceptance_due_at
       FROM revisions_revision r JOIN orders_order o ON o.id = r.order_id
       WHERE r.id = $1`,
      [revisionId],
    );
    expect(stored.rows).toEqual([
      {
        status: "confirmed",
        version: 1,
        request_text: "اصلاحیه تازه برای تأیید",
        confirmed_at: new Date(confirmAt),
        due_at: new Date(dueAt),
        revision_confirmed_at: new Date(confirmAt),
        revision_due_at: new Date(dueAt),
        accepted_at: new Date(acceptedAt),
        acceptance_due_at: new Date(acceptanceDueAt),
      },
    ]);

    const earlier = await client.query(
      `SELECT status, confirmed_at, due_at FROM revisions_revision
       WHERE reference = $1`,
      ["rev-earlier-104505"],
    );
    expect(earlier.rows).toEqual([
      {
        status: "delivered",
        confirmed_at: new Date(oldConfirmedAt),
        due_at: new Date(oldDueAt),
      },
    ]);

    const audits = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE target_type = 'revision' AND target_id = $1
         AND operation = 'confirm_revision'`,
      [String(revisionId)],
    );
    expect(audits.rows).toEqual([{ count: 1 }]);

    const amendment = await sendUpdate(
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:1`,
        revision_text: "اصلاحیه پس از تأیید",
      },
      "s10-04-t5-amend",
    );
    expect(amendment.status).toBe(409);
    expect(amendment.body.reason).toBe("revision_locked");
  } finally {
    await client.end();
    await control("/__control/clock", { now: null });
  }
}, 60_000);
