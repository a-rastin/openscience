import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { buildZip, docx, pdfOfSize } from "./spec09-ticket03-fixtures";

function archiveOfSize(size: number): Buffer {
  const overhead = buildZip([
    { name: "main.pdf", content: pdfOfSize(1000) },
    { name: "main.docx", content: docx() },
  ]).length;
  const pdfSize = 1000 + size - overhead;
  const archive = buildZip([
    { name: "main.pdf", content: pdfOfSize(pdfSize) },
    { name: "main.docx", content: docx() },
  ]);
  expect(archive.length).toBe(size);
  return archive;
}

test("A 50,000,000-byte ZIP is accepted while 50,000,001 bytes is rejected with a Persian smaller-file request and no side effects", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES (990302, 'مشتری ۹۹۰۳۰۲', NOW(), 0) RETURNING id::int AS id`,
    );
    const customerId = customer.rows[0].id as number;
    const seed = async (reference: string) => {
      const result = await client.query(
        `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
         VALUES ($1, $2, 'Size $2', '', 'accepted', 'paper', 1, TRUE)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      return result.rows[0].id as number;
    };

    const session = await createManagerSession("archive-size-manager-990302");

    const acceptedId = await seed("archive-size-ok-990302");
    const acceptedPath = `/admin/orders/order/${acceptedId}/archive/`;
    const acceptedPage = await fetchAdminPage(state, acceptedPath, session);
    expect(acceptedPage.status).toBe(200);
    const accepted = await postAdminMultipart(
      state,
      acceptedPath,
      session,
      acceptedPage,
      { expected_version: "1", correlation_key: "size-ok-990302" },
      { field: "archive", name: "delivery.zip", content: archiveOfSize(50_000_000) },
    );
    expect(accepted.status, accepted.html.slice(0, 500)).toBe(302);
    const stored = await client.query(
      `SELECT size, available, purpose, version
       FROM orders_filereference
       WHERE order_id = $1 AND purpose = 'archive'`,
      [acceptedId],
    );
    expect(stored.rows).toEqual([
      { size: 50_000_000, available: true, purpose: "archive", version: 2 },
    ]);

    const rejectedId = await seed("archive-size-over-990302");
    const rejectedPath = `/admin/orders/order/${rejectedId}/archive/`;
    const rejectedPage = await fetchAdminPage(state, rejectedPath, session);
    const oversized = Buffer.concat([archiveOfSize(50_000_000), Buffer.from([0])]);
    expect(oversized.length).toBe(50_000_001);
    const rejected = await postAdminMultipart(
      state,
      rejectedPath,
      session,
      rejectedPage,
      { expected_version: "1", correlation_key: "size-over-990302" },
      { field: "archive", name: "delivery.zip", content: oversized },
    );
    expect(rejected.status).toBe(400);
    expect(rejected.html).toMatch(/کوچک/);
    expect(rejected.html).toMatch(/بفرستید/);
    const sideEffects = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_filereference WHERE order_id = $1) AS archives,
         (SELECT count(*)::int FROM orders_documentmirror m
          JOIN orders_filereference f ON f.id = m.file_reference_id
          WHERE f.order_id = $1) AS mirrors,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $2) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE payload->>'order_reference' = $3) AS works,
         (SELECT count(*)::int FROM payments_paymentattempt pa
          JOIN payments_paymentobligation po ON po.id = pa.obligation_id
          JOIN quotes_quote q ON q.id = po.quote_id
          WHERE q.order_id = $1) AS attempts,
         (SELECT count(*)::int FROM wallet_walletledgerentry l
          JOIN wallet_walletgrant g ON g.id = l.grant_id
          WHERE g.customer_id = (SELECT customer_id FROM orders_order WHERE id = $1)) AS ledger,
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT version FROM orders_order WHERE id = $1) AS version`,
      [rejectedId, "size-over-990302", "archive-size-over-990302"],
    );
    expect(sideEffects.rows).toEqual([
      {
        archives: 0,
        mirrors: 0,
        audits: 0,
        works: 0,
        attempts: 0,
        ledger: 0,
        state: "accepted",
        version: 1,
      },
    ]);

    for (const id of [acceptedId, rejectedId]) {
      await client.query(
        "DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' IN (SELECT reference FROM orders_order WHERE id = $1)",
        [id],
      );
      await client.query("DELETE FROM orders_order WHERE id = $1", [id]);
    }
    await client.query(
      "DELETE FROM audit_manageraction WHERE correlation_key IN ($1, $2)",
      ["size-ok-990302", "size-over-990302"],
    );
  } finally {
    await client.end();
  }
}, 180_000);
