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

test("Marking revised files ready queues release once, keeps the Revision open and retries a failed mirror", async () => {
  const state = readHarnessState();
  const sender = "105002";
  const reference = "revision-ready-105002";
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
  try {
    const customerId = (
      await client.query(
        "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2) RETURNING id::int AS id",
        [Number(sender), `مشتری ${sender}`],
      )
    ).rows[0].id as number;
    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Ready order', 'Researcher', 'paper', 'delivered', TRUE, 2)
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
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'paid')`,
      [quoteId],
    );
    const originalArchiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
        [orderId, `original-${reference}`],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id, message_id, sent_at)
       VALUES ($1, $2, 2, $3, 802, '2026-09-20T08:30:00Z')`,
      [orderId, originalArchiveId, Number(sender)],
    );
    const revisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            confirmed_at, due_at, request_text)
         VALUES ($1, $2, 350, 'confirmed', 'paid', 1, '2026-10-01T12:00:00Z',
                 '2027-01-01T10:00:00Z', '2027-01-05T10:00:00Z', 'اصلاحیه')
         RETURNING id::int AS id`,
        [orderId, `rev-ready-${sender}`],
      )
    ).rows[0].id as number;

    const session = await createManagerSession("revision-ready-manager-105002");
    const uploadPath = `/admin/orders/order/${orderId}/archive/`;
    const uploadPage = await fetchAdminPage(state, uploadPath, session);
    const revisedBytes = validArchive("paper");
    const uploaded = await postAdminMultipart(
      state,
      uploadPath,
      session,
      uploadPage,
      {
        expected_version: "2",
        correlation_key: "s10-05-ready-archive",
        revision_id: String(revisionId),
      },
      { field: "archive", name: "revised.zip", content: revisedBytes },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const revised = (
      await client.query(
        `SELECT id::int AS id, reference FROM orders_filereference
         WHERE order_id = $1 AND revision_id = $2`,
        [orderId, revisionId],
      )
    ).rows[0] as { id: number; reference: string };
    const mirrorWork = (
      await client.query(
        `SELECT w.id::int AS id FROM outbox_outboxwork w
         JOIN orders_documentmirror m ON m.work_id = w.id
         WHERE m.file_reference_id = $1`,
        [revised.id],
      )
    ).rows[0] as { id: number };

    expect((await control("PUT", { mode: "confirmed_failure" })).status).toBe(200);
    const failedMirror = await runOutbox([
      "worker",
      "--work-id",
      String(mirrorWork.id),
    ]);
    expect(failedMirror.code, failedMirror.stderr).toBe(0);
    const mirrorRow = await client.query(
      "SELECT status, attempt_count, failure_reason FROM outbox_outboxwork WHERE id = $1",
      [mirrorWork.id],
    );
    expect(mirrorRow.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 1,
      failure_reason: "telegram_rejected",
    });

    const readyPath = `/admin/revisions/revision/${revisionId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, session);
    expect(readyPage.status).toBe(200);
    expect(readyPage.html).toContain('name="expected_version" value="3"');
    expect(readyPage.html).toContain("Mark revised files ready");

    const ready = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "3",
      correlation_key: "s10-05-ready",
    });
    expect(ready.status, ready.html.slice(0, 500)).toBe(302);
    const revisionRow = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [revisionId],
    );
    expect(revisionRow.rows[0].status).toBe("confirmed");
    const releases = await client.query(
      `SELECT id::int AS id, target_version, payload, effect_key
       FROM outbox_outboxwork WHERE effect_key = $1`,
      [`release:${reference}:v3`],
    );
    expect(releases.rows).toHaveLength(1);
    expect(releases.rows[0]).toMatchObject({
      target_version: 3,
      effect_key: `release:${reference}:v3`,
    });
    expect(releases.rows[0].payload).toEqual({
      order_reference: reference,
      telegram_id: Number(sender),
      document_reference: revised.reference,
    });
    const action = await client.query(
      "SELECT operation, after FROM audit_manageraction WHERE correlation_key = $1",
      ["s10-05-ready"],
    );
    expect(action.rows[0].operation).toBe("mark_revision_ready");
    expect(action.rows[0].after).toMatchObject({
      archive_reference: revised.reference,
      version: 3,
      release_effect_key: `release:${reference}:v3`,
    });
    const obligations = await client.query(
      `SELECT kind, amount, status FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [quoteId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 200, status: "paid" },
      { kind: "final_payment", amount: 200, status: "paid" },
    ]);

    const replay = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "3",
      correlation_key: "s10-05-ready",
    });
    expect(replay.status).toBe(302);
    const second = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "3",
      correlation_key: "s10-05-ready-second",
    });
    expect(second.status).toBe(409);
    const releaseCount = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = $1",
      [`release:${reference}:v3`],
    );
    expect(releaseCount.rows[0].count).toBe(1);
    const actionCount = await client.query(
      "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_type = 'revision' AND target_id = $1 AND operation = 'mark_revision_ready'",
      [String(revisionId)],
    );
    expect(actionCount.rows[0].count).toBe(1);

    expect((await control("PUT", { mode: "success" })).status).toBe(200);
    expect(
      (
        await control("PUT", {
          messageDate: "2027-01-02T10:00:00Z",
        })
      ).status,
    ).toBe(200);
    const releaseId = releases.rows[0].id as number;
    const releaseWorker = await runOutbox([
      "worker",
      "--work-id",
      String(releaseId),
    ]);
    expect(releaseWorker.code, releaseWorker.stderr).toBe(0);
    const telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(sender);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(revisedBytes);
    const revisedSend = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1 AND file_reference_id = $2",
      [orderId, revised.id],
    );
    expect(revisedSend.rows[0].count).toBe(1);
    const mirrorStillPending = await client.query(
      "SELECT status, attempt_count FROM outbox_outboxwork WHERE id = $1",
      [mirrorWork.id],
    );
    expect(mirrorStillPending.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 1,
    });

    const retryPath = `/admin/orders/documentmirror/${mirrorWork.id}/retry/`;
    const retryPage = await fetchAdminPage(state, retryPath, session);
    const retried = await postAdminForm(state, retryPath, session, retryPage, {
      correlation_key: "s10-05-mirror-retry",
    });
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const mirrorRetryWorker = await runOutbox([
      "worker",
      "--work-id",
      String(mirrorWork.id),
    ]);
    expect(mirrorRetryWorker.code, mirrorRetryWorker.stderr).toBe(0);
    const telegramAfterMirror = await control("GET");
    expect(telegramAfterMirror.documentUploads).toHaveLength(2);
    expect(telegramAfterMirror.documentUploads[1].chatId).toBe(
      state.staffChannelId,
    );
  } finally {
    await client.end();
  }
}, 60_000);
