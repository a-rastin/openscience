import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Deletion removes private bytes and requests channel copy removal while unresolved Telegram outcomes stay visible and retry without claimed success", async () => {
  const state = readHarnessState();
  const senderId = "990704";
  const reference = "cleanup-failures-order-990704";
  const fixedNow = "2027-02-05T09:00:00Z";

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

  let updateId = 990704000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `cleanup-${currentUpdateId}`,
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
       VALUES ($1, $2, 'Cleanup order', 'Researcher 990704',
               'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const makeDocument = async (
      suffix: string,
      messageId: number,
      version: number,
    ) => {
      const bytes = Buffer.from(`PK\x03\x04${suffix}-990704`);
      const path = join(state.privateDocumentRoot, suffix);
      writeFileSync(path, bytes);
      const file = await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version)
         VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, $6)
         RETURNING id::int AS id`,
        [
          orderId,
          suffix,
          path,
          createHash("sha256").update(bytes).digest("hex"),
          bytes.length,
          version,
        ],
      );
      const work = await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('document_mirror', 'completed', $1, $2, $3::jsonb,
                 1, 0, $4, '', $4)
         RETURNING id::int AS id`,
        [
          `document_mirror:${suffix}`,
          version,
          JSON.stringify({
            order_reference: reference,
            document_reference: suffix,
            version,
            purpose: "archive",
          }),
          fixedNow,
        ],
      );
      await client.query(
        `INSERT INTO orders_documentmirror
           (file_reference_id, work_id, channel_id, message_id, sent_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [
          file.rows[0].id,
          work.rows[0].id,
          state.staffChannelId,
          messageId,
          fixedNow,
        ],
      );
      return { id: file.rows[0].id as number, path };
    };
    const first = await makeDocument("cleanup-first-990704", 601, 2);
    const second = await makeDocument("cleanup-second-990704", 602, 2);

    const session = await createManagerSession("cleanup-manager-990704");
    const retentionPath = "/admin/orders/retentionreview/";
    const page = await fetchAdminPage(state, retentionPath, session);
    expect(page.status).toBe(200);
    expect(page.html.toLowerCase()).toContain("recipients");

    const deletedFirst = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${first.id}/delete/`,
      session,
      page,
      { correlation_key: "cleanup-delete-first-990704", reason: "Retention" },
    );
    expect(deletedFirst.status).toBe(302);
    expect(existsSync(first.path)).toBe(false);
    let telegram = await control("GET");
    expect(telegram.deletedMessages).toContainEqual({
      chatId: state.staffChannelId,
      messageId: 601,
    });

    expect((await setTelegram({ deleteMode: "timeout" })).status).toBe(200);
    const deletedSecond = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${second.id}/delete/`,
      session,
      page,
      {
        correlation_key: "cleanup-delete-second-990704",
        reason: "Retention",
      },
    );
    expect(deletedSecond.status).toBe(302);
    expect(existsSync(second.path)).toBe(false);
    const afterTimeout = await client.query(
      `SELECT d.id::int AS deletion_id, t.status, t.failure_reason, t.attempts
       FROM orders_documentdeletion d
       JOIN orders_deletioncleanuptask t ON t.deletion_id = d.id
       WHERE d.file_reference_id = $1 AND t.target_type = 'channel_copy'`,
      [second.id],
    );
    expect(afterTimeout.rows).toHaveLength(1);
    expect(afterTimeout.rows[0].status).toBe("unresolved");
    expect(afterTimeout.rows[0].failure_reason).toBe(
      "telegram_outcome_uncertain",
    );
    expect(afterTimeout.rows[0].attempts).toBe(1);
    const timeoutPage = await fetchAdminPage(state, retentionPath, session);
    expect(timeoutPage.status).toBe(200);
    expect(timeoutPage.html).toContain("unresolved");
    expect(timeoutPage.html).toContain("telegram_outcome_uncertain");
    const stillBlocked = await client.query(
      "SELECT available FROM orders_filereference WHERE id = $1",
      [second.id],
    );
    expect(stillBlocked.rows[0].available).toBe(false);
    telegram = await control("GET");
    expect(
      telegram.deletedMessages.some(
        (entry: { messageId: number }) => entry.messageId === 602,
      ),
    ).toBe(false);

    expect((await setTelegram({ deleteMode: "denied" })).status).toBe(200);
    const deniedRetry = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${afterTimeout.rows[0].deletion_id}/retry/`,
      session,
      timeoutPage,
      { correlation_key: "cleanup-retry-denied-990704" },
    );
    expect(deniedRetry.status).toBe(302);
    const afterDenied = await client.query(
      `SELECT status, failure_reason, attempts
       FROM orders_deletioncleanuptask
       WHERE deletion_id = $1 AND target_type = 'channel_copy'`,
      [afterTimeout.rows[0].deletion_id],
    );
    expect(afterDenied.rows[0].status).toBe("unresolved");
    expect(afterDenied.rows[0].failure_reason).toBe("telegram_rejected");
    expect(afterDenied.rows[0].attempts).toBe(2);

    expect((await setTelegram({ deleteMode: "success" })).status).toBe(200);
    const successRetry = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${afterTimeout.rows[0].deletion_id}/retry/`,
      session,
      timeoutPage,
      { correlation_key: "cleanup-retry-success-990704" },
    );
    expect(successRetry.status).toBe(302);
    telegram = await control("GET");
    expect(telegram.deletedMessages).toContainEqual({
      chatId: state.staffChannelId,
      messageId: 602,
    });
    const afterSuccess = await client.query(
      `SELECT status, attempts FROM orders_deletioncleanuptask
       WHERE deletion_id = $1 AND target_type = 'channel_copy'`,
      [afterTimeout.rows[0].deletion_id],
    );
    expect(afterSuccess.rows[0]).toEqual({ status: "completed", attempts: 3 });

    const completedRetry = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${afterTimeout.rows[0].deletion_id}/retry/`,
      session,
      timeoutPage,
      { correlation_key: "cleanup-retry-complete-990704" },
    );
    expect(completedRetry.status).toBe(302);
    const finalTelegram = await control("GET");
    expect(
      finalTelegram.deletedMessages.filter(
        (entry: { messageId: number }) => entry.messageId === 602,
      ),
    ).toHaveLength(1);
  } finally {
    await client.end();
  }
}, 90_000);
