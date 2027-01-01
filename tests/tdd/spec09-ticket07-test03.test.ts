import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Deletion blocks leased release and queued mirror workers, denied retrieval and resend, and tracks an in-flight channel copy for removal", async () => {
  const state = readHarnessState();
  const senderId = "990703";
  const reference = "race-delete-order-990703";
  const fixedNow = "2027-02-04T09:00:00Z";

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
  const setClock = (now: string) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  const setTelegram = (body: Record<string, unknown>) =>
    fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  let updateId = 990703000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `race-delete-${currentUpdateId}`,
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", {
    memberships: { [senderId]: { status: "member" } },
  });
  expect((await setClock(fixedNow)).status).toBe(200);
  expect((await update({ kind: "message", text: "/start" })).status).toBe(200);

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'Race deletion order', 'Researcher 990703',
               'paper', 'paid_awaiting_delivery', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const makeFile = async (suffix: string) => {
      const bytes = Buffer.from(`PK\x03\x04${suffix}-990703`);
      const path = join(state.privateDocumentRoot, suffix);
      writeFileSync(path, bytes);
      const result = await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version)
         VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 2)
         RETURNING id::int AS id`,
        [
          orderId,
          suffix,
          path,
          createHash("sha256").update(bytes).digest("hex"),
          bytes.length,
        ],
      );
      return result.rows[0].id as number;
    };
    const targetId = await makeFile("race-target-990703");
    const inflightId = await makeFile("race-inflight-990703");
    const makeWork = async (
      workType: string,
      effectKey: string,
      documentReference: string,
      extra?: { status: string; claimToken: string; lease: string },
    ) => {
      const payload = JSON.stringify({
        order_reference: reference,
        document_reference: documentReference,
        telegram_id: Number(senderId),
        version: 2,
      });
      const result = await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at,
            claim_token, lease_expires_at)
         VALUES ($1, $2, $3, 2, $4::jsonb, 0, 0, $5, '', $5, $6, $7)
         RETURNING id::int AS id`,
        [
          workType,
          extra?.status ?? "pending",
          effectKey,
          payload,
          fixedNow,
          extra?.claimToken ?? null,
          extra?.lease ?? null,
        ],
      );
      return result.rows[0].id as number;
    };
    const targetMirrorId = await makeWork(
      "document_mirror",
      "document_mirror:race-target-990703",
      "race-target-990703",
    );
    const targetReleaseId = await makeWork(
      "file_release",
      `release:${reference}:v2`,
      "race-target-990703",
      {
        status: "pending",
        claimToken: "leased-worker-990703",
        lease: "2027-02-04T09:05:00Z",
      },
    );
    const inflightMirrorId = await makeWork(
      "document_mirror",
      "document_mirror:race-inflight-990703",
      "race-inflight-990703",
    );
    const attempt = await client.query(
      `INSERT INTO orders_deliveryattempt
         (order_id, file_reference_id, version, recipient_telegram_id,
          status, kind, failure_reason, outcome, created_at, updated_at)
       VALUES ($1, $2, 2, $3, 'uncertain', 'initial',
               'telegram_outcome_uncertain', $4::jsonb, $5, $5)
       RETURNING id::int AS id`,
      [
        orderId,
        targetId,
        Number(senderId),
        JSON.stringify({
          state: "uncertain",
          reason: "telegram_outcome_uncertain",
        }),
        fixedNow,
      ],
    );
    const attemptId = attempt.rows[0].id as number;

    const session = await createManagerSession("race-delete-manager-990703");
    const retentionPath = "/admin/orders/retentionreview/";
    const page = await fetchAdminPage(state, retentionPath, session);
    expect(page.status).toBe(200);
    const deleted = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${targetId}/delete/`,
      session,
      page,
      { correlation_key: "delete-race-target-990703", reason: "Retention" },
    );
    expect(deleted.status).toBe(302);

    for (const workId of [targetMirrorId, targetReleaseId]) {
      const worker = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(worker.code, worker.stderr).toBe(0);
    }
    const afterWorkers = await control("GET");
    expect(afterWorkers.documentUploads).toHaveLength(0);
    const workRows = await client.query(
      `SELECT status, completed_at FROM outbox_outboxwork
       WHERE id = ANY($1::int[]) ORDER BY id`,
      [[targetMirrorId, targetReleaseId]],
    );
    expect(
      workRows.rows.map((row) => ({ status: row.status, done: row.completed_at !== null })),
    ).toEqual([
      { status: "skipped", done: true },
      { status: "skipped", done: true },
    ]);

    const download = await fetch(
      `${state.baseUrl}/admin/orders/retentionreview/${targetId}/download/`,
      {
        headers: { Cookie: `sessionid=${session}` },
        redirect: "manual",
      },
    );
    expect([403, 404]).toContain(download.status);

    const retrieval = await update({
      kind: "callback",
      text: `file:${reference}:race-target-990703`,
    });
    expect(retrieval.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    const resendPath = `/admin/orders/deliveryattempt/${attemptId}/resend/`;
    const resendPage = await fetchAdminPage(state, resendPath, session);
    const resend = await postAdminForm(state, resendPath, session, resendPage, {
      correlation_key: "resend-deleted-990703",
    });
    expect(resend.status).toBe(409);
    const attempts = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliveryattempt WHERE order_id = $1",
      [orderId],
    );
    expect(attempts.rows[0].count).toBe(1);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    expect((await setTelegram({ sendDelayMs: 300 })).status).toBe(200);
    const inflightWorker = runOutbox([
      "worker",
      "--work-id",
      String(inflightMirrorId),
    ]);
    let inFlight = false;
    for (let attemptIndex = 0; attemptIndex < 100; attemptIndex += 1) {
      const status = await control("GET");
      if (status.inFlight >= 1) {
        inFlight = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(inFlight).toBe(true);
    const inflightDeleted = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${inflightId}/delete/`,
      session,
      page,
      { correlation_key: "delete-race-inflight-990703", reason: "Retention" },
    );
    expect(inflightDeleted.status).toBe(302);
    const inflightResult = await inflightWorker;
    expect(inflightResult.code, inflightResult.stderr).toBe(0);
    expect((await control("GET")).documentUploads).toHaveLength(1);
    const deletion = await client.query(
      `SELECT d.id::int AS id, t.message_id::int AS message_id,
              t.channel_id, t.status
       FROM orders_documentdeletion d
       JOIN orders_deletioncleanuptask t ON t.deletion_id = d.id
       WHERE d.file_reference_id = $1 AND t.target_type = 'channel_copy'`,
      [inflightId],
    );
    expect(deletion.rows).toHaveLength(1);
    expect(deletion.rows[0].channel_id).toBe(state.staffChannelId);
    expect(deletion.rows[0].message_id).toBeGreaterThan(0);
    expect(["pending", "unresolved"]).toContain(deletion.rows[0].status);

    expect((await setTelegram({ sendDelayMs: 0, deleteMode: "success" })).status).toBe(200);
    const retryPage = await fetchAdminPage(state, retentionPath, session);
    const retried = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${deletion.rows[0].id}/retry/`,
      session,
      retryPage,
      { correlation_key: "retry-inflight-cleanup-990703" },
    );
    expect(retried.status).toBe(302);
    const telegram = await control("GET");
    expect(telegram.deletedMessages).toContainEqual({
      chatId: state.staffChannelId,
      messageId: deletion.rows[0].message_id,
    });
    const completedTask = await client.query(
      `SELECT status FROM orders_deletioncleanuptask
       WHERE deletion_id = $1 AND target_type = 'channel_copy'`,
      [deletion.rows[0].id],
    );
    expect(completedTask.rows[0].status).toBe("completed");
  } finally {
    await client.end();
  }
}, 90_000);
