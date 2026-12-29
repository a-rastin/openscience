import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Private HTTP failures return stable reasons and allowed next actions for each error class", async () => {
  const state = readHarnessState();
  const ownerId = "840401";
  const malformedId = "840402";
  const deniedId = "840403";
  const missingAuthId = "840404";
  const missingOrderId = "840405";
  const timeoutId = "840406";
  const reference = "opaque-order-840401";
  const initialTitle = "عنوان اولیه 840401";
  const staleTitle = "عنوان کهنه 840401";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const postRaw = async (
    body: string,
    senderId: string,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        ...headers,
      },
      body,
    });
    return { status: response.status, body: await response.json() };
  };

  const sendUpdate = async (
    senderId: string,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ) =>
    postRaw(
      JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
      senderId,
      {
        Authorization: `Bearer ${state.botApiToken}`,
        ...extraHeaders,
      },
    );

  await control("PUT", {
    memberships: {
      [deniedId]: { status: "left" },
      [timeoutId]: { mode: "timeout" },
    },
  });

  try {
    const malformed = await postRaw(
      JSON.stringify([]),
      malformedId,
      { Authorization: `Bearer ${state.botApiToken}` },
    );
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({
      reason: "invalid_request_body",
      action: "submit_valid_json_body",
    });

    const malformedJson = await postRaw(
      "{not valid json",
      malformedId,
      { Authorization: `Bearer ${state.botApiToken}` },
    );
    expect(malformedJson.status).toBe(400);
    expect(malformedJson.body).toEqual({
      reason: "invalid_request_body",
      action: "submit_valid_json_body",
    });

    const missingAuth = await sendUpdate(
      missingAuthId,
      { kind: "message", text: "/start" },
      { Authorization: "" },
    );
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.body).toEqual({
      reason: "missing_bot_credentials",
      action: "provide_bot_credentials",
    });

    const denied = await sendUpdate(deniedId, {
      kind: "message",
      text: "/start",
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });

    const missingOrder = await sendUpdate(missingOrderId, {
      kind: "callback",
      text: `order:opaque-missing-840405`,
    });
    expect(missingOrder.status).toBe(404);
    expect(missingOrder.body).toEqual({
      reason: "order_not_found",
      action: "return_to_main_menu",
    });

    const started = await sendUpdate(ownerId, {
      kind: "message",
      text: "/start",
    });
    expect(started.status).toBe(200);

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
        [ownerId],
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
          2,
        ],
      );

      const staleEdit = await sendUpdate(
        ownerId,
        {
          kind: "callback",
          text: `edit_title:${reference}:1`,
          title: staleTitle,
        },
        { "Idempotency-Key": "retry-840401-stale" },
      );
      expect(staleEdit.status).toBe(409);
      expect(staleEdit.body).toMatchObject({
        reason: "order_version_conflict",
        action: "open_order_detail",
        order: { reference, title: initialTitle, version: 2 },
      });

      const stored = await client.query(
        "SELECT title, version FROM orders_order WHERE reference = $1",
        [reference],
      );
      expect(stored.rows).toEqual([{ title: initialTitle, version: 2 }]);
    } finally {
      await client.end();
    }

    const temporaryFailure = await sendUpdate(timeoutId, {
      kind: "message",
      text: "/start",
    });
    expect(temporaryFailure.status).toBe(503);
    expect(temporaryFailure.body).toMatchObject({
      reason: "membership_check_unavailable",
      action: "retry_membership_check",
    });
  } finally {
    await control("PUT", { memberships: {} });
  }
});
