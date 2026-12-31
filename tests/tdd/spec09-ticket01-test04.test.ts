import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A storage write failure leaves no reference or advancement and retries without duplicating", async () => {
  const state = readHarnessState();
  const senderId = "990104";
  const displayName = "مشتری ۹۹۰۱۰۴";
  const privateRoot = join(dirname(state.logFile), "private-documents");
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: { "retry-doc": pdf.toString("base64") },
    }),
  });
  expect(control.ok).toBe(true);

  let nextUpdateId = 990104001;
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
    forcedUpdateId?: number,
  ) => {
    const currentUpdateId = forcedUpdateId ?? nextUpdateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return {
      status: response.status,
      updateStatus: response.headers.get("X-Telegram-Update-Status"),
      body: await response.json(),
    };
  };

  const started = await sendUpdate(
    { kind: "callback", text: "intake:start:paper" },
    "spec09-storage-start",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;
  const chosen = await sendUpdate(
    { kind: "callback", text: `intake:answer:${reference}:source_type:1:thesis` },
    "spec09-storage-source-type",
  );
  expect(chosen.status).toBe(200);

  const uploadBody = {
    kind: "message",
    text: "",
    telegram_document: { file_id: "retry-doc", file_size: pdf.length, file_name: "thesis.pdf" },
  } as const;
  const uploadKey = "spec09-storage-upload";
  const failureUpdateId = 990104003;

  const hadRoot = existsSync(privateRoot);
  const backup = `${privateRoot}-backup-${Date.now()}`;
  if (hadRoot) renameSync(privateRoot, backup);
  writeFileSync(privateRoot, "not a directory");
  let failed;
  try {
    failed = await sendUpdate(uploadBody, uploadKey, failureUpdateId);
  } finally {
    if (existsSync(privateRoot)) unlinkSync(privateRoot);
    if (hadRoot) renameSync(backup, privateRoot);
  }
  expect(failed.status).toBe(503);
  expect(failed.updateStatus).toBe("failed");
  expect(failed.body).toMatchObject({
    reason: "temporary_failure",
    action: "retry_with_same_request",
  });

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const owner = await client.query(
      `SELECT o.id::int AS order_id, d.id::int AS draft_id
       FROM orders_order o JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    const orderId = owner.rows[0].order_id as number;
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM orders_filereference WHERE order_id = $1",
          [orderId],
        )
      ).rows[0].count,
    ).toBe(0);
    const failedDraft = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(failedDraft.rows).toEqual([{ current_step: "source", version: 2, answers: 1 }]);
    const retry = await client.query(
      `SELECT count(*)::int AS count FROM access_mutationretry
       WHERE customer_id = (SELECT customer_id FROM orders_intakedraft WHERE reference = $1)
         AND action = 'intake_answer' AND retry_key = $2`,
      [reference, uploadKey],
    );
    expect(retry.rows[0].count).toBe(0);
    const inbox = await client.query(
      `SELECT completed_at FROM access_updateinbox WHERE update_id = $1`,
      [failureUpdateId],
    );
    expect(inbox.rows).toHaveLength(1);
    expect(inbox.rows[0].completed_at).toBeNull();

    const retried = await sendUpdate(uploadBody, uploadKey, failureUpdateId);
    expect(retried.status).toBe(200);
    expect(retried.updateStatus).toBe("completed");
    expect(retried.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "instructions",
        version: 3,
        answers: { source_type: "thesis" },
      },
    });
    const fileReference = retried.body.draft.answers.source as string;

    const replayedSameUpdate = await sendUpdate(uploadBody, uploadKey, failureUpdateId);
    expect(replayedSameUpdate.status).toBe(200);
    expect(replayedSameUpdate.body).toEqual(retried.body);

    const replayedNewUpdate = await sendUpdate(uploadBody, uploadKey, 990104004);
    expect(replayedNewUpdate.status).toBe(200);
    expect(replayedNewUpdate.body).toEqual(retried.body);

    const files = await client.query(
      `SELECT f.reference, f.storage_path, f.size, f.checksum
       FROM orders_filereference f WHERE f.order_id = $1`,
      [orderId],
    );
    expect(files.rows).toHaveLength(1);
    expect(files.rows[0].reference).toBe(fileReference);
    expect(files.rows[0].size).toBe(pdf.length);
    expect(existsSync(files.rows[0].storage_path)).toBe(true);
    expect(readFileSync(files.rows[0].storage_path)).toEqual(pdf);
    const retries = await client.query(
      `SELECT count(*)::int AS count FROM access_mutationretry
       WHERE customer_id = (SELECT customer_id FROM orders_intakedraft WHERE reference = $1)
         AND action = 'intake_answer' AND retry_key = $2`,
      [reference, uploadKey],
    );
    expect(retries.rows[0].count).toBe(1);
    const finalDraft = await client.query(
      "SELECT current_step, version FROM orders_intakedraft WHERE reference = $1",
      [reference],
    );
    expect(finalDraft.rows).toEqual([{ current_step: "instructions", version: 3 }]);
  } finally {
    await client.end();
  }
}, 60_000);
