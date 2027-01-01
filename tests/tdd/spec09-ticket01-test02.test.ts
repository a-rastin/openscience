import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

function filesUnder(directory: string): Buffer[] {
  if (!existsSync(directory)) return [];
  const files: Buffer[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile()) files.push(readFileSync(path));
  }
  return files;
}

test("Unsafe and malformed uploads are rejected and quarantined while truncated downloads stay unavailable", async () => {
  const state = readHarnessState();
  const senderId = "990102";
  const displayName = "مشتری ۹۹۰۱۰۲";
  const tempRoot = dirname(state.logFile);
  const privateRoot = join(tempRoot, "private-documents");
  const quarantineRoot = join(tempRoot, "quarantine");
  const sentinel = join(tempRoot, "must-not-run.txt");
  if (existsSync(sentinel)) unlinkSync(sentinel);

  const script = Buffer.from(
    `#!/bin/sh\ntouch "${sentinel.replace(/\\/g, "/")}"\n`,
  );
  const malformedOffice = Buffer.concat([
    Buffer.from("PK\x03\x04"),
    Buffer.from("not-a-valid-office-archive"),
  ]);
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: {
        script: script.toString("base64"),
        "bad-office": malformedOffice.toString("base64"),
        truncated: {
          content: pdf.toString("base64"),
          size: pdf.length + 50,
        },
      },
    }),
  });
  expect(control.ok).toBe(true);

  let updateId = 990102001;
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
    expect(response.headers.get("X-Telegram-Update-Status")).toBe("completed");
    return { status: response.status, body: await response.json() };
  };

  const started = await sendUpdate(
    { kind: "callback", text: "intake:start:paper" },
    "spec09-content-start",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;
  const chosen = await sendUpdate(
    { kind: "callback", text: `intake:answer:${reference}:source_type:1:thesis` },
    "spec09-content-source-type",
  );
  expect(chosen.status).toBe(200);

  for (const [index, fileId, fileSize, file_name, reason] of [
    [0, "script", script.length, "malware.pdf", "invalid_document"],
    [1, "bad-office", malformedOffice.length, "document.docx", "invalid_document"],
    [2, "truncated", undefined, "document.pdf", "document_unavailable"],
  ] as const) {
    const document: Record<string, unknown> = { file_id: fileId, file_name };
    if (fileSize !== undefined) document.file_size = fileSize;
    const rejected = await sendUpdate(
      { kind: "message", text: "", telegram_document: document },
      `spec09-content-reject-${index}`,
    );
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({
      reason,
      draft: {
        reference,
        step: "source",
        version: 2,
        answers: { source_type: "thesis" },
      },
    });
    const serialized = JSON.stringify(rejected.body);
    expect(serialized).not.toContain(privateRoot);
    expect(serialized).not.toContain(quarantineRoot);
  }

  expect(existsSync(sentinel)).toBe(false);
  expect(quarantineRoot.startsWith(privateRoot)).toBe(false);
  const quarantined = filesUnder(quarantineRoot);
  expect(
    quarantined.some((content) => content.equals(script)),
  ).toBe(true);
  expect(
    quarantined.some((content) => content.equals(malformedOffice)),
  ).toBe(true);
  expect(
    filesUnder(privateRoot).some(
      (content) => content.equals(script) || content.equals(malformedOffice),
    ),
  ).toBe(false);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const order = await client.query(
      `SELECT o.id::int AS order_id
       FROM orders_order o JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    const orderId = order.rows[0].order_id as number;
    const files = await client.query(
      `SELECT count(*)::int AS files FROM orders_filereference WHERE order_id = $1`,
      [orderId],
    );
    expect(files.rows[0].files).toBe(0);
    const draft = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(draft.rows).toEqual([{ current_step: "source", version: 2, answers: 1 }]);
  } finally {
    await client.end();
  }
}, 60_000);
