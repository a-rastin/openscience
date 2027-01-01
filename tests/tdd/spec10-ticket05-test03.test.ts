import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Revised release rechecks membership, checksum, deletion and Revision state before every send and controlled resend recovers an unknown outcome", async () => {
  const state = readHarnessState();
  const sender = "105003";
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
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
  const setMembership = async (status: string) => {
    await control("PUT", { memberships: { [sender]: { status } } });
  };
  let uploadsBefore = 0;
  try {
    const customerId = (
      await client.query(
        "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2) RETURNING id::int AS id",
        [Number(sender), `مشتری ${sender}`],
      )
    ).rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    await control("PUT", {
      memberships: { [sender]: { status: "member" } },
      mode: "success",
      messageDate: "2027-01-03T10:00:00Z",
    });
    uploadsBefore = (await control("GET")).documentUploads.length;

    const seed = async (
      suffix: string,
      content: Buffer,
      revisionStatus = "confirmed",
    ) => {
      const reference = `revision-checks-${suffix}`;
      const orderId = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, offering, state,
              intake_completed, version)
           VALUES ($1, $2, 'Checks', 'Researcher', 'paper', 'delivered', TRUE, 3)
           RETURNING id::int AS id`,
          [customerId, reference],
        )
      ).rows[0].id as number;
      const quoteId = (
        await client.query(
          `INSERT INTO quotes_quote (order_id, option, total, duration)
           VALUES ($1, 'standard', 400, 4) RETURNING id::int AS id`,
          [orderId],
        )
      ).rows[0].id as number;
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'paid')`,
        [quoteId],
      );
      const revisionId = (
        await client.query(
          `INSERT INTO revisions_revision
             (order_id, reference, fee, status, eligibility, version, submitted_at,
              confirmed_at, due_at, request_text)
           VALUES ($1, $2, 0, $3, 'free', 1, '2026-10-01T12:00:00Z',
                   '2027-01-01T10:00:00Z', '2027-01-05T10:00:00Z', 'اصلاحیه')
           RETURNING id::int AS id`,
          [orderId, `rev-${suffix}-${sender}`, revisionStatus],
        )
      ).rows[0].id as number;
      const archiveReference = `stale-archive-${suffix}-${sender}`;
      const storagePath = join(state.privateDocumentRoot, archiveReference);
      writeFileSync(storagePath, content);
      const fileId = (
        await client.query(
          `INSERT INTO orders_filereference
             (order_id, reference, purpose, available, storage_path, checksum,
              size, version, revision_id)
           VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 3, $6)
           RETURNING id::int AS id`,
          [
            orderId,
            archiveReference,
            storagePath,
            createHash("sha256").update(content).digest("hex"),
            content.length,
            revisionId,
          ],
        )
      ).rows[0].id as number;
      const payload = JSON.stringify({
        order_reference: reference,
        telegram_id: Number(sender),
        document_reference: archiveReference,
      });
      const workId = (
        await client.query(
          `INSERT INTO outbox_outboxwork
             (work_type, status, effect_key, target_version, payload, attempt_count,
              verification_attempt_count, next_retry_at, failure_reason, created_at)
           VALUES ('file_release', 'pending', $1, 3, $2::jsonb, 0, 0, '2027-01-03T09:00:00Z', '', '2027-01-03T09:00:00Z')
           RETURNING id::int AS id`,
          [`release:${reference}:v3`, payload],
        )
      ).rows[0].id as number;
      return {
        reference,
        orderId,
        revisionId,
        archiveReference,
        storagePath,
        fileId,
        workId,
      };
    };

    const departed = await seed("departure", Buffer.from("PK\x03\x04departure"));
    await setMembership("left");
    const workerDeparted = await runOutbox([
      "worker",
      "--work-id",
      String(departed.workId),
    ]);
    expect(workerDeparted.code, workerDeparted.stderr).toBe(0);
    let workRow = await client.query(
      "SELECT status, failure_reason FROM outbox_outboxwork WHERE id = $1",
      [departed.workId],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "waiting_for_membership",
      failure_reason: "channel_membership_required",
    });
    let revisionRow = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [departed.revisionId],
    );
    expect(revisionRow.rows[0].status).toBe("confirmed");
    let sends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [departed.orderId],
    );
    expect(sends.rows[0].count).toBe(0);
    expect((await control("GET")).documentUploads.length).toBe(uploadsBefore);

    await setMembership("member");
    const workerRejoined = await runOutbox([
      "worker",
      "--work-id",
      String(departed.workId),
    ]);
    expect(workerRejoined.code, workerRejoined.stderr).toBe(0);
    let telegram = await control("GET");
    expect(telegram.documentUploads.length).toBe(uploadsBefore + 1);
    expect(telegram.documentUploads.at(-1).chatId).toBe(sender);
    expect(
      Buffer.from(telegram.documentUploads.at(-1).contentBase64, "base64"),
    ).toEqual(Buffer.from("PK\x03\x04departure"));
    sends = await client.query(
      "SELECT version, recipient_telegram_id, message_id FROM orders_deliverysend WHERE order_id = $1",
      [departed.orderId],
    );
    expect(sends.rows).toHaveLength(1);
    expect(sends.rows[0]).toMatchObject({
      version: 3,
      recipient_telegram_id: Number(sender),
    });

    const tampered = await seed("tampered", Buffer.from("PK\x03\x04tampered"));
    writeFileSync(tampered.storagePath, Buffer.from("PK\x03\x04changed"));
    const workerTampered = await runOutbox([
      "worker",
      "--work-id",
      String(tampered.workId),
    ]);
    expect(workerTampered.code, workerTampered.stderr).toBe(0);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [tampered.workId],
    );
    expect(workRow.rows[0].status).toBe("skipped");
    expect(workRow.rows[0].outcome.reason).toBe("release_archive_unavailable");
    revisionRow = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [tampered.revisionId],
    );
    expect(revisionRow.rows[0].status).toBe("confirmed");
    expect((await control("GET")).documentUploads.length).toBe(uploadsBefore + 1);

    const deleted = await seed("deleted", Buffer.from("PK\x03\x04deleted"));
    await client.query(
      `INSERT INTO orders_documentdeletion (file_reference_id, deleted_at, reason, created_at)
       VALUES ($1, '2027-01-03T09:00:00Z', 'retention', '2027-01-03T09:00:00Z')`,
      [deleted.fileId],
    );
    const workerDeleted = await runOutbox([
      "worker",
      "--work-id",
      String(deleted.workId),
    ]);
    expect(workerDeleted.code, workerDeleted.stderr).toBe(0);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [deleted.workId],
    );
    expect(workRow.rows[0].status).toBe("skipped");
    expect(workRow.rows[0].outcome.reason).toBe("document_deleted");
    expect((await control("GET")).documentUploads.length).toBe(uploadsBefore + 1);

    const unknown = await seed("unknown", Buffer.from("PK\x03\x04unknown"));
    await control("PUT", { mode: "drop_after_act" });
    const workerUnknown = await runOutbox([
      "worker",
      "--work-id",
      String(unknown.workId),
    ]);
    expect(workerUnknown.code, workerUnknown.stderr).toBe(0);
    workRow = await client.query(
      "SELECT status FROM outbox_outboxwork WHERE id = $1",
      [unknown.workId],
    );
    expect(workRow.rows[0].status).toBe("uncertain");
    revisionRow = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [unknown.revisionId],
    );
    expect(revisionRow.rows[0].status).toBe("confirmed");
    sends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [unknown.orderId],
    );
    expect(sends.rows[0].count).toBe(0);
    const attempt = (
      await client.query(
        "SELECT id::int AS id FROM orders_deliveryattempt WHERE order_id = $1",
        [unknown.orderId],
      )
    ).rows[0] as { id: number };
    await control("PUT", { mode: "success" });
    const resendPath = `/admin/orders/deliveryattempt/${attempt.id}/resend/`;
    const session = await createManagerSession("revision-checks-manager-105003");
    const resendPage = await fetchAdminPage(state, resendPath, session);
    const resumed = await postAdminForm(state, resendPath, session, resendPage, {
      correlation_key: "s10-05-resend",
    });
    expect(resumed.status, resumed.html.slice(0, 500)).toBe(302);
    const attempts = await client.query(
      `SELECT status, kind FROM orders_deliveryattempt
       WHERE order_id = $1 ORDER BY id`,
      [unknown.orderId],
    );
    expect(attempts.rows).toEqual([
      { status: "uncertain", kind: "initial" },
      { status: "confirmed", kind: "resend" },
    ]);
    sends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [unknown.orderId],
    );
    expect(sends.rows[0].count).toBe(1);

    const stale = await seed(
      "stale",
      Buffer.from("PK\x03\x04stale"),
      "awaiting_confirmation",
    );
    const uploadsBeforeStale = (await control("GET")).documentUploads.length;
    const workerStale = await runOutbox([
      "worker",
      "--work-id",
      String(stale.workId),
    ]);
    expect(workerStale.code, workerStale.stderr).toBe(0);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [stale.workId],
    );
    expect(workRow.rows[0].status).toBe("skipped");
    expect(workRow.rows[0].outcome.reason).toBe("release_ineligible");
    expect((await control("GET")).documentUploads.length).toBe(
      uploadsBeforeStale,
    );
    revisionRow = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [stale.revisionId],
    );
    expect(revisionRow.rows[0].status).toBe("awaiting_confirmation");
  } finally {
    await control("PUT", { mode: "success" });
    await client.end();
  }
}, 90_000);
