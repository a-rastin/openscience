import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A Customer who loses access cannot retrieve an earlier Order response by replaying its retry key", async () => {
  const state = readHarnessState();
  const customerId = "830208";
  const reference = "opaque-order-830208";
  const initialTitle = "عنوان اولیه 830208";
  const editedTitle = "عنوان محرمانه 830208";
  const retryKey = "retry-830208-edit";
  const updateId = 230208;

  const control = async (memberships: Record<string, Record<string, unknown>>) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships }),
    });
    expect(response.status).toBe(200);
  };

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control({ [customerId]: { status: "member" } });
  await sendUpdate({ kind: "message", text: "/start" });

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
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customer.rows[0].id, reference, initialTitle, "", "awaiting_review", "thesis_proposal", 1],
    );

    const edit = {
      update_id: updateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: editedTitle,
    };
    const first = await sendUpdate(edit);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      order: { reference, title: editedTitle, version: 2 },
    });

    await control({ [customerId]: { status: "left" } });

    const replay = await sendUpdate(edit);
    expect(replay.status).toBe(403);
    expect(replay.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    expect(JSON.stringify(replay.body)).not.toContain(editedTitle);
    expect(JSON.stringify(replay.body)).not.toContain(reference);

    await control({ [customerId]: { status: "member" } });
    const restored = await sendUpdate(edit);
    expect(restored.status).toBe(200);
    expect(restored.body).toEqual(first.body);
  } finally {
    await client.end();
  }
});
