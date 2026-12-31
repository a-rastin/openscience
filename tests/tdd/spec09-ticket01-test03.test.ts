import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { readHarnessState } from "../harness/state";

const repoRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

test("Accepted uploads persist verified bytes with metadata, ownership checks and authorized Manager review access", async () => {
  const state = readHarnessState();
  const senderId = "990103";
  const displayName = "مشتری ۹۹۰۱۰۳";
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const privateRoot = join(dirname(state.logFile), "private-documents");

  const setControl = async (membershipStatus: string) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberships: { [senderId]: { status: membershipStatus } },
        files: { "valid-doc": pdf.toString("base64") },
      }),
    });
    expect(response.ok).toBe(true);
  };
  await setControl("member");

  let updateId = 990103001;
  const sendUpdate = async (body: Record<string, unknown>, retryKey: string) => {
    const currentUpdateId = updateId++;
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
      headers: response.headers,
      body: await response.json(),
    };
  };

  const started = await sendUpdate(
    { kind: "callback", text: "intake:start:paper" },
    "spec09-persist-start",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;
  const chosen = await sendUpdate(
    { kind: "callback", text: `intake:answer:${reference}:source_type:1:thesis` },
    "spec09-persist-source-type",
  );
  expect(chosen.status).toBe(200);

  await setControl("left");
  const denied = await sendUpdate(
    {
      kind: "message",
      text: "",
      telegram_document: { file_id: "valid-doc", file_size: pdf.length, file_name: "thesis.pdf" },
    },
    "spec09-persist-denied",
  );
  expect(denied.status).toBe(403);
  expect(denied.body).toMatchObject({ reason: "channel_membership_required" });
  expect(denied.headers.get("X-Telegram-Update-Status")).toBe("completed");

  await setControl("member");
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const before = await client.query(
      `SELECT o.id::int AS order_id
       FROM orders_order o JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    const orderId = before.rows[0].order_id as number;
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM orders_filereference WHERE order_id = $1",
          [orderId],
        )
      ).rows[0].count,
    ).toBe(0);

    const uploadBody = {
      kind: "message",
      text: "",
      telegram_document: { file_id: "valid-doc", file_size: pdf.length, file_name: "thesis.pdf" },
    };
    const uploadKey = "spec09-persist-upload";
    const accepted = await sendUpdate(uploadBody, uploadKey);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "instructions",
        version: 3,
        answers: { source_type: "thesis" },
      },
    });
    const fileReference = accepted.body.draft.answers.source as string;
    expect(typeof fileReference).toBe("string");

    const replaySameUpdate = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": "990103004",
        "Idempotency-Key": uploadKey,
      },
      body: JSON.stringify({
        update_id: 990103004,
        display_name: displayName,
        chat_type: "private",
        ...uploadBody,
      }),
    });
    expect(replaySameUpdate.status).toBe(200);
    expect(await replaySameUpdate.json()).toEqual(accepted.body);
    const replayed = await sendUpdate(uploadBody, uploadKey);
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual(accepted.body);

    const stored = await client.query(
      `SELECT f.id::int AS id, f.reference, f.storage_path, f.available,
              f.purpose, f.checksum, f.size, f.version, f.revision_id,
              f.order_id::int AS order_id
       FROM orders_filereference f JOIN orders_order o ON f.order_id = o.id
       WHERE o.reference = $1`,
      [reference],
    );
    expect(stored.rows).toHaveLength(1);
    const file = stored.rows[0];
    expect(file).toMatchObject({
      reference: fileReference,
      available: true,
      purpose: "source",
      checksum: createHash("sha256").update(pdf).digest("hex"),
      size: pdf.length,
      version: 1,
      revision_id: null,
      order_id: orderId,
    });
    const storagePath = file.storage_path as string;
    expect(storagePath.startsWith(privateRoot)).toBe(true);
    expect(privateRoot.startsWith(repoRoot)).toBe(false);
    expect(storagePath.startsWith(repoRoot)).toBe(false);
    expect(existsSync(storagePath)).toBe(true);
    expect(readFileSync(storagePath)).toEqual(pdf);
    expect(JSON.stringify(accepted.body)).not.toContain(storagePath);
    expect(JSON.stringify(accepted.body)).not.toContain("storage_path");
    const log = existsSync(state.logFile) ? readFileSync(state.logFile, "utf8") : "";
    expect(log).not.toContain(storagePath);

    const discarded = await sendUpdate(
      { kind: "callback", text: `intake:discard:${reference}:3` },
      "spec09-persist-discard",
    );
    expect(discarded.status).toBe(200);

    const second = await sendUpdate(
      { kind: "callback", text: "intake:start:paper" },
      "spec09-persist-second-start",
    );
    expect(second.status).toBe(200);
    const secondReference = second.body.draft.reference as string;
    expect(secondReference).not.toBe(reference);
    const secondChosen = await sendUpdate(
      { kind: "callback", text: `intake:answer:${secondReference}:source_type:1:thesis` },
      "spec09-persist-second-source-type",
    );
    expect(secondChosen.status).toBe(200);
    const borrowed = await sendUpdate(
      {
        kind: "callback",
        text: `intake:answer:${secondReference}:source:2`,
        file_reference: fileReference,
      },
      "spec09-persist-borrowed",
    );
    expect(borrowed.status).toBe(400);
    expect(borrowed.body).toMatchObject({
      reason: "invalid_answer",
      draft: {
        reference: secondReference,
        step: "source",
        version: 2,
        answers: { source_type: "thesis" },
      },
    });
    expect(JSON.stringify(borrowed.body)).not.toContain(fileReference);

    await client.query("UPDATE orders_order SET state = 'awaiting_review' WHERE id = $1", [orderId]);
    const manager = "spec09-document-manager";
    const session = await createManagerSession(manager);
    const orderPath = `/admin/orders/order/${orderId}/change/`;
    const documentPath = `/admin/orders/order/${orderId}/documents/${file.id}/`;
    const page = await fetchAdminPage(state, orderPath, session);
    expect(page.status).toBe(200);
    expect(page.html).toContain(`href="${documentPath}"`);
    expect(page.html).not.toContain(storagePath);
    expect(page.html).not.toContain(fileReference);
    expect((await fetchAdminPage(state, documentPath)).status).toBe(302);
    const unprivileged = "spec09-document-unprivileged";
    const staffSession = await createManagerSession(unprivileged);
    await client.query("UPDATE auth_user SET is_superuser = FALSE WHERE username = $1", [unprivileged]);
    expect((await fetchAdminPage(state, documentPath, staffSession)).status).toBe(403);
    const download = await fetch(`${state.baseUrl}${documentPath}`, {
      headers: { Cookie: `sessionid=${session}` },
    });
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(pdf);
    const audit = await client.query(
      `SELECT a.target_type, a.target_id, a.operation, a.after
       FROM audit_manageraction a JOIN auth_user u ON u.id = a.manager_id
       WHERE a.operation = 'download_order_document' AND u.username = $1`,
      [manager],
    );
    expect(audit.rows).toEqual([
      {
        target_type: "file_reference",
        target_id: String(file.id),
        operation: "download_order_document",
        after: { order_reference: reference },
      },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
