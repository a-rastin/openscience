import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Conflicting request under an existing update ID returns 409 and preserves the original receipt", async () => {
  const state = readHarnessState();
  const ownerId = "860301";
  const otherId = "860302";
  const reference = "opaque-order-860301";
  const updateId = 260301;
  const title = "عنوان 860301";

  const sendUpdate = async (
    senderId: string,
    body: Record<string, unknown>,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": `retry-${body.update_id ?? "read"}`,
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await sendUpdate(ownerId, { kind: "message", text: "/start" });
  await sendUpdate(otherId, { kind: "message", text: "/start" });

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const owner = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [ownerId],
    );
    expect(owner.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        owner.rows[0].id,
        reference,
        title,
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );

    const orderRequest = {
      update_id: updateId,
      kind: "callback",
      text: `order:${reference}`,
    };
    const original = await sendUpdate(ownerId, orderRequest);
    expect(original.status).toBe(200);
    expect(original.body).toMatchObject({
      order: { reference, title },
    });

    const receipt = await client.query(
      `SELECT sender_id, customer_id, payload, result, result_status, completed_at
       FROM access_updateinbox WHERE update_id = $1`,
      [updateId],
    );
    expect(receipt.rows).toHaveLength(1);
    const before = JSON.stringify(receipt.rows[0]);

    const otherCustomer = await sendUpdate(otherId, orderRequest);
    expect(otherCustomer.status).toBe(409);
    expect(otherCustomer.body).toEqual({
      reason: "update_id_conflict",
      action: "use_new_update_id",
    });

    const changedContent = await sendUpdate(ownerId, {
      ...orderRequest,
      text: `order:${reference}`,
      title: "محتوای متفاوت 860301",
    });
    expect(changedContent.status).toBe(409);
    expect(changedContent.body).toEqual({
      reason: "update_id_conflict",
      action: "use_new_update_id",
    });

    const after = await client.query(
      `SELECT sender_id, customer_id, payload, result, result_status, completed_at
       FROM access_updateinbox WHERE update_id = $1`,
      [updateId],
    );
    expect(after.rows).toHaveLength(1);
    expect(JSON.stringify(after.rows[0])).toBe(before);

    const replay = await sendUpdate(ownerId, orderRequest);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(original.body);
  } finally {
    await client.end();
  }
});

test("Changed input under an existing pending update ID is rejected without processing the receipt", async () => {
  const state = readHarnessState();
  const customerId = "860303";
  const reference = "opaque-order-860303";
  const updateId = 260303;
  const initialTitle = "عنوان اولیه 860303";
  const originalTitle = "عنوان اصلی 860303";
  const changedTitle = "عنوان جایگزین 860303";

  const sendUpdate = async (
    senderId: string,
    body: Record<string, unknown>,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": `retry-${body.update_id ?? "read"}`,
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await sendUpdate(customerId, { kind: "message", text: "/start" });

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
      [
        customer.rows[0].id,
        reference,
        initialTitle,
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );

    await client.query(
      `INSERT INTO access_updateinbox
       (update_id, sender_id, customer_id, payload, result, result_status, created_at, completed_at)
       VALUES ($1, $2, $3, $4, NULL, NULL, NOW(), NULL)`,
      [
        updateId,
        Number(customerId),
        customer.rows[0].id,
        JSON.stringify({
          update_id: updateId,
          display_name: `مشتری ${customerId}`,
          chat_type: "private",
          kind: "callback",
          text: `edit_title:${reference}:1`,
          title: originalTitle,
          retry_key: `retry-${updateId}`,
        }),
      ],
    );

    const conflicting = await sendUpdate(customerId, {
      update_id: updateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: changedTitle,
    });
    expect(conflicting.status).toBe(409);
    expect(conflicting.body).toEqual({
      reason: "update_id_conflict",
      action: "use_new_update_id",
    });

    const order = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(order.rows).toEqual([{ title: initialTitle, version: 1 }]);

    const receipt = await client.query(
      "SELECT payload, result, result_status, completed_at FROM access_updateinbox WHERE update_id = $1",
      [updateId],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0].payload).toMatchObject({
      title: originalTitle,
      retry_key: `retry-${updateId}`,
    });
    expect(receipt.rows[0].result).toBeNull();
    expect(receipt.rows[0].result_status).toBeNull();
    expect(receipt.rows[0].completed_at).toBeNull();
  } finally {
    await client.end();
  }
});
