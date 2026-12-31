import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const MAX_UPLOAD_SIZE = 20_000_000;

function pdfOfSize(size: number): Buffer {
  const header = Buffer.from("%PDF-1.4\n");
  const footer = Buffer.from("\n%%EOF\n");
  const content = Buffer.alloc(size, 0x0a);
  header.copy(content, 0);
  footer.copy(content, size - footer.length);
  return content;
}

test("An oversized Telegram document is rejected with a Persian smaller-file prompt while the exact limit advances", async () => {
  const state = readHarnessState();
  const senderId = "990101";
  const displayName = "مشتری ۹۹۰۱۰۱";
  const accepted = pdfOfSize(MAX_UPLOAD_SIZE);
  const oversized = pdfOfSize(MAX_UPLOAD_SIZE + 1);

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: {
        "max-size": accepted.toString("base64"),
        "over-size": oversized.toString("base64"),
      },
    }),
  });
  expect(control.ok).toBe(true);

  let updateId = 990101001;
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
    "spec09-size-start",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;
  const chosen = await sendUpdate(
    { kind: "callback", text: `intake:answer:${reference}:source_type:1:thesis` },
    "spec09-size-source-type",
  );
  expect(chosen.status).toBe(200);

  for (const [index, fileSize] of [
    [0, undefined],
    [1, 1024],
  ] as const) {
    const document: Record<string, unknown> = { file_id: "over-size" };
    if (fileSize !== undefined) document.file_size = fileSize;
    const rejected = await sendUpdate(
      { kind: "message", text: "", telegram_document: document },
      `spec09-size-over-${index}`,
    );
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({
      reason: "document_too_large",
      action: "resume_intake",
      draft: {
        reference,
        offering: "paper",
        step: "source",
        version: 2,
        answers: { source_type: "thesis" },
      },
      question: {
        step: "source",
        kind: "file",
        prompt: "فایل پایان‌نامه یا طرح تحقیقاتی خود را بارگذاری کنید",
      },
    });
    expect(rejected.body.message).toMatch(/کوچک/);
    expect(rejected.body.message).toMatch(/بفرستید/);
  }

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
    const unchanged = await client.query(
      `SELECT count(*)::int AS files FROM orders_filereference WHERE order_id = $1`,
      [orderId],
    );
    expect(unchanged.rows[0].files).toBe(0);
    const draft = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(draft.rows).toEqual([{ current_step: "source", version: 2, answers: 1 }]);

    const tooLarge = await sendUpdate(
      { kind: "message", text: "", telegram_document: { file_id: "max-size", file_size: MAX_UPLOAD_SIZE } },
      "spec09-size-ok",
    );
    expect(tooLarge.status).toBe(200);
    expect(tooLarge.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "instructions",
        version: 3,
        answers: { source_type: "thesis" },
      },
    });
    expect(typeof tooLarge.body.draft.answers.source).toBe("string");
  } finally {
    await client.end();
  }
}, 120_000);
