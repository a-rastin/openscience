import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { buildZip, cleanupOrder, docx, pdf } from "./spec09-ticket03-fixtures";

function paperWith(label: string): Buffer {
  return buildZip([
    { name: "main.pdf", content: pdf(label) },
    { name: "main.docx", content: docx() },
  ]);
}

test("Racing two uploads for one version lets one archive win while identical retries return it and replacements cannot change bytes or schedule another copy", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES (990306, 'مشتری ۹۹۰۳۰۶', NOW(), 0) RETURNING id::int AS id`,
    );
    const customerId = customer.rows[0].id as number;
    const session = await createManagerSession("archive-race-manager-990306");
    const seed = async (reference: string) => {
      const result = await client.query(
        `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
         VALUES ($1, $2, $2, '', 'accepted', 'paper', 1, TRUE)
         RETURNING id::int AS id`,
        [customerId, reference],
      );
      return result.rows[0].id as number;
    };

    const first = paperWith("RACE A");
    const second = paperWith("RACE B");

    const raceId = await seed("archive-race-990306");
    const raceReference = "archive-race-990306";
    const racePath = `/admin/orders/order/${raceId}/archive/`;
    const racePage = await fetchAdminPage(state, racePath, session);
    expect(racePage.status).toBe(200);
    const responses = await Promise.all([
      postAdminMultipart(
        state,
        racePath,
        session,
        racePage,
        { expected_version: "1", correlation_key: "race-key-a-990306" },
        { field: "archive", name: "a.zip", content: first },
      ),
      postAdminMultipart(
        state,
        racePath,
        session,
        racePage,
        { expected_version: "1", correlation_key: "race-key-b-990306" },
        { field: "archive", name: "b.zip", content: second },
      ),
    ]);
    expect(responses.map((item) => item.status).sort()).toEqual([302, 409]);
    const raceRows = await client.query(
      `SELECT f.reference, f.version, f.checksum, f.size, f.storage_path,
              o.version AS order_version
       FROM orders_filereference f JOIN orders_order o ON o.id = f.order_id
       WHERE f.order_id = $1 AND f.purpose = 'archive'`,
      [raceId],
    );
    expect(raceRows.rows).toHaveLength(1);
    const winner = raceRows.rows[0];
    expect(winner.version).toBe(2);
    expect(winner.order_version).toBe(2);
    const expectedWinner = [first, second].find(
      (content) =>
        createHash("sha256").update(content).digest("hex") === winner.checksum,
    );
    expect(expectedWinner).toBeDefined();
    expect(readFileSync(winner.storage_path)).toEqual(expectedWinner);
    const raceWork = await client.query(
      `SELECT count(*)::int AS works FROM outbox_outboxwork
       WHERE work_type = 'document_mirror'
         AND payload->>'order_reference' = $1`,
      [raceReference],
    );
    expect(raceWork.rows).toEqual([{ works: 1 }]);
    const raceAudit = await client.query(
      `SELECT correlation_key FROM audit_manageraction
       WHERE correlation_key IN ($1, $2)`,
      ["race-key-a-990306", "race-key-b-990306"],
    );
    expect(raceAudit.rows).toHaveLength(1);

    const retryId = await seed("archive-identical-990306");
    const retryReference = "archive-identical-990306";
    const retryPath = `/admin/orders/order/${retryId}/archive/`;
    const retryPage = await fetchAdminPage(state, retryPath, session);
    expect(retryPage.status).toBe(200);
    const identicalKey = "identical-key-990306";
    const identicalPage = { ...retryPage };
    const simultaneousIdentical = await Promise.all([
      postAdminMultipart(
        state,
        retryPath,
        session,
        identicalPage,
        { expected_version: "1", correlation_key: identicalKey },
        { field: "archive", name: "same.zip", content: first },
      ),
      postAdminMultipart(
        state,
        retryPath,
        session,
        identicalPage,
        { expected_version: "1", correlation_key: identicalKey },
        { field: "archive", name: "same.zip", content: first },
      ),
    ]);
    expect(simultaneousIdentical.map((item) => item.status)).toEqual([302, 302]);
    const replay = await postAdminMultipart(
      state,
      retryPath,
      session,
      retryPage,
      { expected_version: "1", correlation_key: identicalKey },
      { field: "archive", name: "same.zip", content: first },
    );
    expect(replay.status).toBe(302);

    const stored = await client.query(
      `SELECT f.id::int AS id, f.reference, f.version, f.checksum, f.size,
              f.storage_path, o.version AS order_version
       FROM orders_filereference f JOIN orders_order o ON o.id = f.order_id
       WHERE f.order_id = $1 AND f.purpose = 'archive'`,
      [retryId],
    );
    expect(stored.rows).toHaveLength(1);
    const archiveRow = stored.rows[0];
    expect(archiveRow).toMatchObject({
      version: 2,
      order_version: 2,
      checksum: createHash("sha256").update(first).digest("hex"),
      size: first.length,
    });
    expect(readFileSync(archiveRow.storage_path)).toEqual(first);

    const changedSameKey = await postAdminMultipart(
      state,
      retryPath,
      session,
      retryPage,
      { expected_version: "1", correlation_key: identicalKey },
      { field: "archive", name: "same.zip", content: second },
    );
    expect(changedSameKey.status).toBe(409);
    const changedNewKey = await postAdminMultipart(
      state,
      retryPath,
      session,
      retryPage,
      { expected_version: "1", correlation_key: "replacement-key-990306" },
      { field: "archive", name: "replacement.zip", content: second },
    );
    expect(changedNewKey.status).toBe(409);
    const refreshedPage = await fetchAdminPage(state, retryPath, session);
    const changedLatestVersion = await postAdminMultipart(
      state,
      retryPath,
      session,
      refreshedPage,
      { expected_version: "2", correlation_key: "replacement-v2-key-990306" },
      { field: "archive", name: "replacement.zip", content: second },
    );
    expect(changedLatestVersion.status).toBe(409);

    const afterAttempts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_filereference
          WHERE order_id = $1 AND purpose = 'archive') AS archives,
         (SELECT count(*)::int FROM orders_documentmirror m
          JOIN orders_filereference f ON f.id = m.file_reference_id
          WHERE f.order_id = $1) AS mirrors,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'document_mirror'
            AND payload->>'order_reference' = $2) AS works,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE target_type = 'order' AND target_id = $3) AS audits,
         (SELECT checksum FROM orders_filereference
          WHERE order_id = $1 AND purpose = 'archive') AS checksum`,
      [retryId, retryReference, String(retryId)],
    );
    expect(afterAttempts.rows).toEqual([
      {
        archives: 1,
        mirrors: 1,
        works: 1,
        audits: 1,
        checksum: createHash("sha256").update(first).digest("hex"),
      },
    ]);
    expect(readFileSync(archiveRow.storage_path)).toEqual(first);

    await cleanupOrder(client, raceId, raceReference);
    await cleanupOrder(client, retryId, retryReference);
    await client.query(
      `DELETE FROM audit_manageraction
       WHERE correlation_key IN ($1, $2, $3, $4, $5)`,
      [
        "race-key-a-990306",
        "race-key-b-990306",
        identicalKey,
        "replacement-key-990306",
        "replacement-v2-key-990306",
      ],
    );
  } finally {
    await client.end();
  }
}, 120_000);
