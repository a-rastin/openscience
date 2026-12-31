import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("An ambiguous Telegram outcome records uncertainty leaving release pending without a Revision period and refund out of automatic replay", async () => {
  const state = readHarnessState();
  const customerId = "830606";
  const releaseReference = "opaque-order-830606-release";
  const refundReference = "opaque-order-830606-refund";
  const fixedNow = "2026-12-31T15:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [customerId]: { status: "member" } },
    }),
  });
  expect(control.status).toBe(200);
  const setClock = (now: unknown) =>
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
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-830606",
    },
    body: JSON.stringify({
      display_name: `مشتری ${customerId}`,
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(response.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    const insertedReleaseOrder = await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::int AS id",
      [
        customer.rows[0].id,
        releaseReference,
        "عنوان تحویل 830606",
        "",
        "paid_awaiting_delivery",
        "thesis_proposal",
        1,
      ],
    );
    const releaseBytes = Buffer.from("PK\x03\x04uncertain-830606");
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const releasePath = join(
      state.privateDocumentRoot,
      "PRIVATE-DOC-UNCERTAIN-830606",
    );
    writeFileSync(releasePath, releaseBytes);
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum, size, version)
       VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 2)`,
      [
        insertedReleaseOrder.rows[0].id,
        "PRIVATE-DOC-UNCERTAIN-830606",
        releasePath,
        createHash("sha256").update(releaseBytes).digest("hex"),
        releaseBytes.length,
      ],
    );
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        customer.rows[0].id,
        refundReference,
        "عنوان بازگشت 830606",
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830606%'",
    );

    const releaseExample = await runOutbox([
      "example",
      "--work-type",
      "file_release",
      "--effect-key",
      "release:830606:v2",
      "--target-version",
      "2",
      "--order-reference",
      releaseReference,
      "--new-title",
      "عنوان تحویل 830606",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        document_reference: "PRIVATE-DOC-UNCERTAIN-830606",
      }),
    ]);
    expect(releaseExample.code, releaseExample.stderr).toBe(0);
    const releaseId = JSON.parse(releaseExample.stdout).work_id as number;

    const refundExample = await runOutbox([
      "example",
      "--work-type",
      "refund",
      "--effect-key",
      "refund:830606",
      "--target-version",
      "2",
      "--order-reference",
      refundReference,
      "--new-title",
      "عنوان بازگشت 830606",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        telegram_payment_charge_id: "charge-uncertain-830606",
      }),
    ]);
    expect(refundExample.code, refundExample.stderr).toBe(0);
    const refundId = JSON.parse(refundExample.stdout).work_id as number;

    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);

    expect((await setTelegram({ mode: "drop_after_act" })).status).toBe(200);

    const releaseWorker = await runOutbox([
      "worker",
      "--work-id",
      String(releaseId),
    ]);
    expect(releaseWorker.code, releaseWorker.stderr).toBe(0);
    let telegram = await controlState();
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0]).toMatchObject({ chatId: customerId });
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(releaseBytes);
    let row = await client.query(
      `SELECT status, outcome, completed_at, lease_expires_at, claim_token
       FROM outbox_outboxwork WHERE id = $1`,
      [releaseId],
    );
    expect(row.rows[0].status).toBe("uncertain");
    expect(row.rows[0].outcome).toMatchObject({ state: "uncertain" });
    expect(row.rows[0].completed_at).toBeNull();
    expect(row.rows[0].lease_expires_at).toBeNull();
    expect(row.rows[0].claim_token).toBeNull();
    const releaseOrder = await client.query(
      `SELECT state, version, revision_confirmed_at, revision_due_at
       FROM orders_order WHERE reference = $1`,
      [releaseReference],
    );
    expect(releaseOrder.rows[0]).toEqual({
      state: "paid_awaiting_delivery",
      version: 2,
      revision_confirmed_at: null,
      revision_due_at: null,
    });

    const refundWorker = await runOutbox([
      "worker",
      "--work-id",
      String(refundId),
    ]);
    expect(refundWorker.code, refundWorker.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toHaveLength(1);
    expect(telegram.refunds[0]).toMatchObject({
      userId: customerId,
      telegramPaymentChargeId: "charge-uncertain-830606",
    });
    row = await client.query(
      `SELECT status, outcome, completed_at, lease_expires_at, claim_token
       FROM outbox_outboxwork WHERE id = $1`,
      [refundId],
    );
    expect(row.rows[0].status).toBe("uncertain");
    expect(row.rows[0].outcome).toMatchObject({ state: "uncertain" });
    expect(row.rows[0].completed_at).toBeNull();
    expect(row.rows[0].lease_expires_at).toBeNull();
    expect(row.rows[0].claim_token).toBeNull();

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    expect((await setClock("2026-12-31T15:01:01Z")).status).toBe(200);
    const replayDispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(replayDispatch.code, replayDispatch.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.queue).toEqual([{ work_id: refundId }]);

    const replayRefund = await runOutbox([
      "worker",
      "--work-id",
      String(refundId),
    ]);
    expect(replayRefund.code, replayRefund.stderr).toBe(0);
    const replayRelease = await runOutbox([
      "worker",
      "--work-id",
      String(releaseId),
    ]);
    expect(replayRelease.code, replayRelease.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toHaveLength(1);
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toHaveLength(1);

    const releaseAfter = await client.query(
      `SELECT state, version, revision_confirmed_at, revision_due_at
       FROM orders_order WHERE reference = $1`,
      [releaseReference],
    );
    expect(releaseAfter.rows[0]).toEqual(releaseOrder.rows[0]);
  } finally {
    await client.query(
      "DELETE FROM orders_filereference WHERE reference = $1",
      ["PRIVATE-DOC-UNCERTAIN-830606"],
    );
    await client.query(
      "DELETE FROM outbox_refundportion WHERE work_id IN (SELECT id FROM outbox_outboxwork WHERE effect_key LIKE '%830606%')",
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830606%'",
    );
    await client.end();
    await setTelegram({ mode: "success" });
    await setClock(null);
  }
}, 30_000);
