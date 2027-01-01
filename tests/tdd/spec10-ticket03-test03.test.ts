import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision amendment rechecks access and rejects invalid content without losing the prior version", async () => {
  const state = readHarnessState();
  const sender = "103003";
  const foreign = "103004";
  const orderReference = "revision-amend-access-103003";
  const otherReference = "revision-amend-other-103003";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const amendAt = "2026-10-02T12:00:00Z";

  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
  };
  await control("/__control", {
    memberships: {
      [sender]: { status: "member" },
      [foreign]: { status: "member" },
    },
  });
  await control("/__control/clock", { now: submitAt });

  let updateId = 103003001;
  const sendUpdate = async (
    target: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const current = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": target,
        "X-Telegram-Update-Id": String(current),
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        update_id: current,
        display_name: `مشتری ${target}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" }, "s10-03-t3-start"))
        .status,
    ).toBe(200);
    expect(
      (await sendUpdate(foreign, { kind: "message", text: "/start" }, "s10-03-t3-foreign-start"))
        .status,
    ).toBe(200);
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      )
    ).rows[0].id as number;
    const seedOrder = async (reference: string) => {
      const orderId = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, offering, state,
              intake_completed, version)
           VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
           RETURNING id::int AS id`,
          [customerId, reference],
        )
      ).rows[0].id as number;
      const archiveId = (
        await client.query(
          `INSERT INTO orders_filereference
             (order_id, reference, purpose, available, version)
           VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
          [orderId, `archive-${reference}`],
        )
      ).rows[0].id as number;
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id,
            message_id, sent_at)
         VALUES ($1, $2, 2, $3, 703, $4)`,
        [orderId, archiveId, Number(sender), firstSendAt],
      );
      return orderId;
    };
    const orderId = await seedOrder(orderReference);
    await seedOrder(otherReference);
    const foreignFile = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ((SELECT id FROM orders_order WHERE reference = $1),
               'other-order-revision-file-103003', 'revision', TRUE, 1)
       RETURNING id::int AS id`,
      [otherReference],
    );

    const submitted = await sendUpdate(
      sender,
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "متن اولیه",
      },
      "s10-03-t3-submit",
    );
    expect(submitted.status).toBe(200);
    const reference = submitted.body.reference as string;

    await control("/__control/clock", { now: amendAt });
    await control("/__control", {
      memberships: {
        [sender]: { status: "left" },
        [foreign]: { status: "member" },
      },
    });
    const left = await sendUpdate(
      sender,
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:1`,
        revision_text: "اصلاحیه بدون عضویت",
      },
      "s10-03-t3-left",
    );
    expect(left.status).toBe(403);
    expect(left.body.reason).toBe("channel_membership_required");
    await control("/__control", {
      memberships: {
        [sender]: { status: "member" },
        [foreign]: { status: "member" },
      },
    });
    const foreignAttempt = await sendUpdate(
      foreign,
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:1`,
        revision_text: "اصلاحیه مهمان",
      },
      "s10-03-t3-foreign",
    );
    expect(foreignAttempt.status).toBe(404);

    const rejected = [
      {
        body: {
          kind: "callback",
          text: `revision:amend:${orderReference}:1`,
          revision_text: "   ",
        },
        reason: "invalid_revision_content",
      },
      {
        body: {
          kind: "callback",
          text: `revision:amend:${orderReference}:1`,
          file_reference: "other-order-revision-file-103003",
        },
        reason: "invalid_document",
      },
    ];
    for (const [index, entry] of rejected.entries()) {
      const response = await sendUpdate(
        sender,
        entry.body,
        `s10-03-t3-reject-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body.reason).toBe(entry.reason);
      expect(JSON.stringify(response.body)).not.toContain(
        "other-order-revision-file-103003",
      );
    }

    const revision = await client.query(
      `SELECT r.version, r.request_text, r.document_reference,
              (SELECT count(*)::int FROM revisions_revisionversion v
               WHERE v.revision_id = r.id) AS versions
       FROM revisions_revision r WHERE r.reference = $1`,
      [reference],
    );
    expect(revision.rows).toEqual([
      { version: 1, request_text: "متن اولیه", document_reference: "", versions: 1 },
    ]);
    const borrowed = await client.query(
      `SELECT f.revision_id, f.version FROM orders_filereference f
       WHERE f.id = $1`,
      [foreignFile.rows[0].id],
    );
    expect(borrowed.rows).toEqual([{ revision_id: null, version: 1 }]);
    expect(orderId).toEqual(expect.any(Number));
  } finally {
    await client.end();
  }
}, 60_000);
