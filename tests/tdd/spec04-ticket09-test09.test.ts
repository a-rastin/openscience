import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Telegram documents advance intake only after private registration", async () => {
  const state = readHarnessState();
  const senderId = "940910";
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const invalid = Buffer.from([0, 1, 2, 3]);
  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: { source: pdf.toString("base64"), invalid: invalid.toString("base64") },
    }),
  });
  expect(control.ok).toBe(true);

  async function send(updateId: number, kind: string, text: string, document?: object) {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(updateId),
        "Idempotency-Key": `telegram-update-${updateId}`,
      },
      body: JSON.stringify({ update_id: updateId, kind, text, telegram_document: document }),
    });
    expect(response.headers.get("X-Telegram-Update-Status")).toBe("completed");
    return { status: response.status, body: await response.json() };
  }

  const started = await send(94091001, "callback", "intake:start:paper");
  const reference = started.body.draft.reference;
  expect((await send(94091002, "callback", `intake:answer:${reference}:source_type:1:thesis`)).status).toBe(200);

  for (const [index, fileId, fileSize, reason] of [
    [3, "source", 20_000_001, "document_too_large"],
    [4, "invalid", invalid.length, "invalid_document"],
    [5, "missing", pdf.length, "document_unavailable"],
  ] as const) {
    const response = await send(94091000 + index, "message", "", { file_id: fileId, file_size: fileSize });
    expect(response).toMatchObject({
      status: 400,
      body: { reason, draft: { step: "source", version: 2, answers: { source_type: "thesis" } } },
    });
  }

  const document = { file_id: "source", file_size: pdf.length };
  const accepted = await send(94091006, "message", "", document);
  expect(accepted).toMatchObject({ status: 200, body: { draft: { step: "instructions", version: 3 } } });
  expect(await send(94091006, "message", "", document)).toEqual(accepted);
  const extra = await send(94091007, "message", "توضیحات", document);
  expect(extra).toMatchObject({ status: 400, body: { reason: "invalid_answer", draft: { step: "instructions", version: 3 } } });

  const skipped = await send(94091008, "callback", `intake:answer:${reference}:instructions:3`);
  expect(skipped.body.draft.step).toBe("discount_code");
  const completed = await send(94091009, "callback", `intake:answer:${reference}:discount_code:4`);
  expect(completed).toMatchObject({
    status: 200,
    body: { view: "intake_completed", price_offer: { order_reference: reference } },
  });

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT f.reference, f.storage_path, f.available, f.purpose, f.checksum, f.size
       FROM orders_filereference f JOIN orders_order o ON f.order_id = o.id
       WHERE o.reference = $1`,
      [reference],
    );
    expect(rows).toHaveLength(1);
    const [file] = rows;
    expect(file).toMatchObject({
      reference: accepted.body.draft.answers.source,
      available: true,
      purpose: "source",
      checksum: createHash("sha256").update(pdf).digest("hex"),
      size: pdf.length,
    });
    expect(JSON.stringify(accepted.body)).not.toContain(file.storage_path);
    expect(await readFile(file.storage_path)).toEqual(pdf);
  } finally {
    await client.end();
  }
}, 15000);
