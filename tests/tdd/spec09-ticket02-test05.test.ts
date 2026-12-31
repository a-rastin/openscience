import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Withdrawn or quarantined documents produce no outgoing bytes and failed mirrors leave fulfillment eligible", async () => {
  const state = readHarnessState();
  const senderId = "990205";
  const reference = "mirror-availability-order-990205";
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nVALID\n%%EOF\n");
  const deliveryPdf = Buffer.from(
    "%PDF-1.4\n2 0 obj\n<< /Type /Catalog >>\nendobj\nDELIVERY\n%%EOF\n",
  );
  const badScript = Buffer.from("MZ\x90\x00not-a-pdf");

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: {
        "mirror-withdraw-doc": pdf.toString("base64"),
        "mirror-fail-doc": pdf.toString("base64"),
        "mirror-delivery-doc": deliveryPdf.toString("base64"),
        "mirror-bad-doc": badScript.toString("base64"),
      },
    }),
  });
  expect(control.ok).toBe(true);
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
  expect((await setClock("2027-01-03T10:00:00Z")).status).toBe(200);

  const start = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": senderId,
      "Idempotency-Key": "spec09-mirror-availability-start",
    },
    body: JSON.stringify({
      display_name: "مشتری ۹۹۰۲۰۵",
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(start.status).toBe(200);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const order = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, accepted_at)
       VALUES ($1, $2, 'Availability order', '', 'paid_awaiting_delivery', 'paper', 1, NOW())
       RETURNING id::int AS id`,
      [customer.rows[0].id, reference],
    );
    const orderId = order.rows[0].id as number;

    const bad = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-bad-doc",
      "--file-size",
      String(badScript.length),
      "--purpose",
      "source",
      "--retry-key",
      "bad-doc",
      "--version",
      "1",
    ]);
    expect(bad.code).not.toBe(0);
    const afterBad = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_filereference WHERE order_id = $1) AS files,
         (SELECT count(*)::int FROM orders_documentmirror m
          JOIN orders_filereference f ON f.id = m.file_reference_id
          WHERE f.order_id = $1) AS mirrors,
         (SELECT count(*)::int FROM outbox_outboxwork w
          WHERE w.payload->>'order_reference' = $2
            AND w.work_type = 'document_mirror') AS works`,
      [orderId, reference],
    );
    expect(afterBad.rows).toEqual([{ files: 0, mirrors: 0, works: 0 }]);

    const withdrawn = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-withdraw-doc",
      "--file-size",
      String(pdf.length),
      "--purpose",
      "source",
      "--retry-key",
      "withdraw-doc",
      "--version",
      "1",
    ]);
    expect(withdrawn.code, withdrawn.stderr).toBe(0);
    const withdrawnOutput = JSON.parse(withdrawn.stdout);
    await client.query(
      "UPDATE orders_filereference SET available = FALSE WHERE id = $1",
      [withdrawnOutput.file_reference_id],
    );
    const withdrawnWorker = await runOutbox([
      "worker",
      "--work-id",
      String(withdrawnOutput.work_id),
    ]);
    expect(withdrawnWorker.code, withdrawnWorker.stderr).toBe(0);
    expect((await controlState()).documentUploads).toEqual([]);
    const withdrawnWork = await client.query(
      `SELECT w.status, w.outcome, m.message_id
       FROM outbox_outboxwork w
       JOIN orders_documentmirror m ON m.work_id = w.id
       WHERE w.id = $1`,
      [withdrawnOutput.work_id],
    );
    expect(withdrawnWork.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "document_unavailable" },
      message_id: null,
    });

    const failing = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-fail-doc",
      "--file-size",
      String(pdf.length),
      "--purpose",
      "comments",
      "--retry-key",
      "fail-doc",
      "--version",
      "2",
    ]);
    expect(failing.code, failing.stderr).toBe(0);
    const failingOutput = JSON.parse(failing.stdout);
    expect((await setTelegram({ mode: "server_error" })).status).toBe(200);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const worker = await runOutbox([
        "worker",
        "--work-id",
        String(failingOutput.work_id),
      ]);
      expect(worker.code, worker.stderr).toBe(0);
      const row = await client.query(
        "SELECT status, next_retry_at FROM outbox_outboxwork WHERE id = $1",
        [failingOutput.work_id],
      );
      if (attempt < 3) {
        expect(row.rows[0].status).toBe("pending");
        expect(
          (await setClock(new Date(row.rows[0].next_retry_at).toISOString())).status,
        ).toBe(200);
      }
    }
    const failedWork = await client.query(
      "SELECT status, attempt_count, failure_reason FROM outbox_outboxwork WHERE id = $1",
      [failingOutput.work_id],
    );
    expect(failedWork.rows[0]).toEqual({
      status: "exhausted",
      attempt_count: 3,
      failure_reason: "telegram_server_error",
    });
    const available = await client.query(
      "SELECT available FROM orders_filereference WHERE id = $1",
      [failingOutput.file_reference_id],
    );
    expect(available.rows[0].available).toBe(true);
    expect((await controlState()).documentUploads).toEqual([]);

    const delivery = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-delivery-doc",
      "--file-size",
      String(deliveryPdf.length),
      "--purpose",
      "delivery",
      "--retry-key",
      "delivery-doc",
      "--version",
      "1",
    ]);
    expect(delivery.code, delivery.stderr).toBe(0);
    const deliveryOutput = JSON.parse(delivery.stdout);
    const release = await runOutbox([
      "example",
      "--work-type",
      "file_release",
      "--effect-key",
      `release:${reference}`,
      "--target-version",
      "1",
      "--order-reference",
      reference,
      "--new-title",
      "Availability order",
      "--payload",
      JSON.stringify({
        order_reference: reference,
        telegram_id: Number(senderId),
        document_reference: deliveryOutput.reference,
      }),
    ]);
    expect(release.code, release.stderr).toBe(0);
    const releaseWorkId = JSON.parse(release.stdout).work_id;
    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    const releaseWorker = await runOutbox([
      "worker",
      "--work-id",
      String(releaseWorkId),
    ]);
    expect(releaseWorker.code, releaseWorker.stderr).toBe(0);
    const afterRelease = await controlState();
    expect(afterRelease.documents).toEqual([]);
    expect(afterRelease.documentUploads).toHaveLength(1);
    expect(afterRelease.documentUploads[0]).toMatchObject({
      chatId: senderId,
    });
    expect(
      Buffer.from(afterRelease.documentUploads[0].contentBase64, "base64"),
    ).toEqual(deliveryPdf);
    const releaseStored = await client.query(
      "SELECT status FROM outbox_outboxwork WHERE id = $1",
      [releaseWorkId],
    );
    expect(releaseStored.rows[0].status).toBe("completed");
    const orderState = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderState.rows[0].state).toBe("delivered");
  } finally {
    await client.query(
      `DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' = $1`,
      [reference],
    );
    await client.query("DELETE FROM orders_order WHERE reference = $1", [reference]);
    await client.end();
    await setTelegram({ mode: "success" });
    await setClock(null);
  }
}, 90_000);
