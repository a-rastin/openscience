import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Racing a Revision amendment against confirmation preserves reviewed content or requires fresh review", async () => {
  const state = readHarnessState();
  const sender = "104303";
  const orderReference = "revision-race-104303";
  const firstSendAt = "2026-09-22T08:30:30Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const raceAt = "2026-10-02T12:00:00Z";

  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
  };
  await control("/__control", {
    memberships: { [sender]: { status: "member" } },
  });
  await control("/__control/clock", { now: submitAt });

  let updateId = 104303001;
  const sendUpdate = async (body: Record<string, unknown>, retryKey: string) => {
    const current = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(current),
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        update_id: current,
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    await client.query(
      "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2)",
      [Number(sender), `مشتری ${sender}`],
    );
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [Number(sender)],
      )
    ).rows[0].id as number;
    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, orderReference],
      )
    ).rows[0].id as number;
    const archiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
        [orderId, `archive-${orderReference}`],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 747, $4)`,
      [orderId, archiveId, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "نسخه نخست بررسی",
      },
      "s10-04-t3-submit",
    );
    expect(submitted.status).toBe(200);
    const reference = submitted.body.reference as string;
    const revisionId = (
      await client.query(
        "SELECT id::int AS id FROM revisions_revision WHERE reference = $1",
        [reference],
      )
    ).rows[0].id as number;

    const manager = await createManagerSession("revision-race-manager-104303");
    const confirmPath = `/admin/revisions/revision/${revisionId}/confirm/`;
    const page = await fetchAdminPage(state, confirmPath, manager);
    expect(page.status).toBe(200);

    await control("/__control/clock", { now: raceAt });
    const [amendment, confirmation] = await Promise.all([
      sendUpdate(
        {
          kind: "callback",
          text: `revision:amend:${orderReference}:1`,
          revision_text: "نسخه تازه پس از اصلاح",
        },
        "s10-04-t3-amend",
      ),
      postAdminForm(state, confirmPath, manager, page, {
        expected_version: "1",
        correlation_key: "s10-04-t3-confirm",
      }),
    ]);

    if (amendment.status === 200) {
      expect(amendment.body.version).toBe(2);
      expect(confirmation.status).toBe(409);
      expect(confirmation.html).toContain("Latest version is 2");
      expect(confirmation.html).toContain("نسخه تازه پس از اصلاح");
      const stored = await client.query(
        `SELECT r.status, r.version, r.request_text, r.confirmed_at, r.due_at,
                o.revision_confirmed_at, o.revision_due_at,
                (SELECT count(*)::int FROM revisions_revisionversion v
                 WHERE v.revision_id = r.id) AS versions
         FROM revisions_revision r JOIN orders_order o ON o.id = r.order_id
         WHERE r.id = $1`,
        [revisionId],
      );
      expect(stored.rows).toEqual([
        {
          status: "awaiting_confirmation",
          version: 2,
          request_text: "نسخه تازه پس از اصلاح",
          confirmed_at: null,
          due_at: null,
          revision_confirmed_at: null,
          revision_due_at: null,
          versions: 2,
        },
      ]);
      const freshPage = await fetchAdminPage(state, confirmPath, manager);
      const fresh = await postAdminForm(state, confirmPath, manager, freshPage, {
        expected_version: "2",
        correlation_key: "s10-04-t3-fresh-confirm",
      });
      expect(fresh.status).toBe(302);
    } else {
      expect(confirmation.status).toBe(302);
      expect(amendment.status).toBe(409);
      expect(amendment.body.reason).toBe("revision_locked");
      const stored = await client.query(
        `SELECT r.status, r.version, r.request_text,
                (SELECT count(*)::int FROM revisions_revisionversion v
                 WHERE v.revision_id = r.id) AS versions
         FROM revisions_revision r WHERE r.id = $1`,
        [revisionId],
      );
      expect(stored.rows).toEqual([
        {
          status: "confirmed",
          version: 1,
          request_text: "نسخه نخست بررسی",
          versions: 1,
        },
      ]);
    }
  } finally {
    await client.end();
    await control("/__control/clock", { now: null });
  }
}, 60_000);
