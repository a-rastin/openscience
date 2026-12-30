import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("The worker skips obsolete versions, revoked release eligibility and completed effects without sending a file", async () => {
  const state = readHarnessState();
  const customerId = "830604";
  const reference = "opaque-order-830604";
  const fixedNow = "2026-12-31T13:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberships: { [customerId]: { status: "member" } } }),
  });
  expect(control.status).toBe(200);
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-830604",
    },
    body: JSON.stringify({
      display_name: `مشتری ${customerId}`,
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(response.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    const order = await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::int AS id",
      [
        customer.rows[0].id,
        reference,
        "عنوان اولیه 830604",
        "",
        "paid_awaiting_delivery",
        "thesis_proposal",
        5,
      ],
    );
    await client.query(
      "INSERT INTO orders_filereference (order_id, reference) VALUES ($1, $2), ($1, $3), ($1, $4)",
      [
        order.rows[0].id,
        "PRIVATE-DOC-OBSOLETE-830604",
        "PRIVATE-DOC-UNAUTHORIZED-830604",
        "PRIVATE-DOC-COMPLETED-830604",
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830604%'",
    );

    const createRelease = async (
      effectKey: string,
      targetVersion: number,
      documentReference: string,
    ) => {
      const result = await runOutbox([
        "example",
        "--work-type",
        "file_release",
        "--effect-key",
        effectKey,
        "--target-version",
        String(targetVersion),
        "--order-reference",
        reference,
        "--new-title",
        `عنوان نسخه ${targetVersion} 830604`,
        "--payload",
        JSON.stringify({
          order_reference: reference,
          telegram_id: Number(customerId),
          document_reference: documentReference,
        }),
      ]);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout).work_id as number;
    };

    const obsoleteId = await createRelease(
      "release:830604:obsolete",
      5,
      "PRIVATE-DOC-OBSOLETE-830604",
    );
    const unauthorizedId = await createRelease(
      "release:830604:unauthorized",
      6,
      "PRIVATE-DOC-UNAUTHORIZED-830604",
    );
    const completedId = await createRelease(
      "release:830604:completed",
      6,
      "PRIVATE-DOC-COMPLETED-830604",
    );

    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);

    const obsolete = await runOutbox([
      "worker",
      "--work-id",
      String(obsoleteId),
    ]);
    expect(obsolete.code, obsolete.stderr).toBe(0);
    let telegram = await controlState();
    expect(telegram.documents).toEqual([]);
    let row = await client.query(
      `SELECT status, outcome, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [obsoleteId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "target_version_changed" },
    });
    expect(row.rows[0].completed_at).not.toBeNull();
    expect(row.rows[0].lease_expires_at).toBeNull();

    await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberships: { [customerId]: { status: "left" } },
      }),
    });
    expect((await setClock(fixedNow)).status).toBe(200);
    const unauthorized = await runOutbox([
      "worker",
      "--work-id",
      String(unauthorizedId),
    ]);
    expect(unauthorized.code, unauthorized.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.documents).toEqual([]);
    row = await client.query(
      `SELECT status, outcome, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [unauthorizedId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_ineligible" },
    });
    expect(row.rows[0].completed_at).not.toBeNull();
    expect(row.rows[0].lease_expires_at).toBeNull();

    await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberships: { [customerId]: { status: "member" } },
      }),
    });
    expect((await setClock(fixedNow)).status).toBe(200);
    const completed = await runOutbox([
      "worker",
      "--work-id",
      String(completedId),
    ]);
    expect(completed.code, completed.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.documents).toHaveLength(1);
    expect(telegram.documents[0]).toMatchObject({
      chatId: customerId,
      document: "PRIVATE-DOC-COMPLETED-830604",
    });

    const completedRow = await client.query(
      `SELECT status, outcome, attempt_count, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [completedId],
    );
    expect(completedRow.rows[0]).toMatchObject({
      status: "completed",
      attempt_count: 1,
      outcome: { state: "succeeded", action: "send_document" },
    });

    const replay = await runOutbox([
      "worker",
      "--work-id",
      String(completedId),
    ]);
    expect(replay.code, replay.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.documents).toHaveLength(1);
    const afterReplay = await client.query(
      `SELECT status, outcome, attempt_count, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [completedId],
    );
    expect(afterReplay.rows[0]).toEqual(completedRow.rows[0]);
  } finally {
    await client.query(
      "DELETE FROM orders_filereference WHERE reference = ANY($1)",
      [
        [
          "PRIVATE-DOC-OBSOLETE-830604",
          "PRIVATE-DOC-UNAUTHORIZED-830604",
          "PRIVATE-DOC-COMPLETED-830604",
        ],
      ],
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830604%'",
    );
    await client.end();
    await setClock(null);
  }
}, 30_000);
