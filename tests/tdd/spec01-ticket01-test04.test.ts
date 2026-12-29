import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Customer resolution is concurrency-safe and ignores form identity claims", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const conflictingDisplayName = "هم‌نام 700021 و 700022";

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  const sendUpdate = (headers: Record<string, string>, body: Record<string, unknown>) =>
    fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });

  try {
    // Missing sender identity must not fall back to form identity.
    const missingResponse = await sendUpdate(
      {},
      {
        kind: "message",
        display_name: "مشتری بدون هویت",
        text: "/start",
        telegram_id: 700025,
        customer_id: 1,
      },
    );
    expect(missingResponse.status).toBe(400);
    const missingBody = await missingResponse.json();
    expect(missingBody).toMatchObject({
      reason: "missing_sender_identity",
      action: "provide_telegram_sender_id",
    });

    // Malformed sender identity must not fall back to form identity.
    for (const malformed of ["not-a-number", "0", "-5", "700026.5"]) {
      const malformedResponse = await sendUpdate(
        { "X-Telegram-Sender-Id": malformed },
        {
          kind: "message",
          display_name: `مشتری ${malformed}`,
          text: "/start",
          telegram_id: 700026,
          customer_id: 1,
        },
      );
      expect(malformedResponse.status).toBe(400);
      const malformedBody = await malformedResponse.json();
      expect(malformedBody).toMatchObject({
        reason: "invalid_sender_identity",
        action: "provide_numeric_telegram_sender_id",
      });
    }

    const rejectedIdentities = await client.query(
      "SELECT telegram_id FROM access_customer WHERE telegram_id IN ($1, $2, $3, $4)",
      [700025, 700026, 0, -5],
    );
    expect(rejectedIdentities.rows).toHaveLength(0);

    // Conflicting form identity cannot change the resolved Customer.
    const senderAResponse = await sendUpdate(
      { "X-Telegram-Sender-Id": "700023" },
      { kind: "message", display_name: "مشتری الف 700023", text: "/start" },
    );
    expect(senderAResponse.status).toBe(200);
    expect(await senderAResponse.json()).toEqual(acknowledgement);

    const senderARow = await client.query(
      "SELECT id, telegram_id, display_name FROM access_customer WHERE telegram_id = $1",
      ["700023"],
    );
    expect(senderARow.rows).toHaveLength(1);
    const senderAId = senderARow.rows[0].id;

    const senderBResponse = await sendUpdate(
      { "X-Telegram-Sender-Id": "700024" },
      {
        kind: "message",
        display_name: "مشتری ب 700024",
        text: "/start",
        customer_id: senderAId,
        telegram_id: 700023,
      },
    );
    expect(senderBResponse.status).toBe(200);
    expect(await senderBResponse.json()).toEqual(acknowledgement);

    const senderBRows = await client.query(
      "SELECT telegram_id, display_name FROM access_customer WHERE telegram_id = $1",
      ["700024"],
    );
    expect(senderBRows.rows).toHaveLength(1);
    expect(String(senderBRows.rows[0].telegram_id)).toBe("700024");
    expect(senderBRows.rows[0].display_name).toBe("مشتری ب 700024");

    const senderAUnchanged = await client.query(
      "SELECT telegram_id, display_name FROM access_customer WHERE telegram_id = $1",
      ["700023"],
    );
    expect(senderAUnchanged.rows).toHaveLength(1);
    expect(String(senderAUnchanged.rows[0].telegram_id)).toBe("700023");
    expect(senderAUnchanged.rows[0].display_name).toBe("مشتری الف 700023");

    // Simultaneous first requests and a later retry resolve to one Customer.
    const simultaneousResponses = await Promise.all([
      sendUpdate(
        { "X-Telegram-Sender-Id": "700021" },
        { kind: "message", display_name: conflictingDisplayName, text: "/start" },
      ),
      sendUpdate(
        { "X-Telegram-Sender-Id": "700021" },
        { kind: "message", display_name: conflictingDisplayName, text: "/start" },
      ),
    ]);
    for (const response of simultaneousResponses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(acknowledgement);
    }

    const retryResponse = await sendUpdate(
      { "X-Telegram-Sender-Id": "700021" },
      { kind: "message", display_name: conflictingDisplayName, text: "/start" },
    );
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toEqual(acknowledgement);

    const senderOneRows = await client.query(
      "SELECT telegram_id, display_name FROM access_customer WHERE telegram_id = $1",
      ["700021"],
    );
    expect(senderOneRows.rows).toHaveLength(1);
    expect(String(senderOneRows.rows[0].telegram_id)).toBe("700021");
    expect(senderOneRows.rows[0].display_name).toBe(conflictingDisplayName);

    // A different sender with the same display name resolves to another Customer.
    const senderTwoResponse = await sendUpdate(
      { "X-Telegram-Sender-Id": "700022" },
      { kind: "message", display_name: conflictingDisplayName, text: "/start" },
    );
    expect(senderTwoResponse.status).toBe(200);
    expect(await senderTwoResponse.json()).toEqual(acknowledgement);

    const senderTwoRows = await client.query(
      "SELECT telegram_id, display_name FROM access_customer WHERE telegram_id = $1",
      ["700022"],
    );
    expect(senderTwoRows.rows).toHaveLength(1);
    expect(String(senderTwoRows.rows[0].telegram_id)).toBe("700022");
    expect(senderTwoRows.rows[0].display_name).toBe(conflictingDisplayName);

    const sameNameRows = await client.query(
      "SELECT telegram_id FROM access_customer WHERE display_name = $1",
      [conflictingDisplayName],
    );
    expect(sameNameRows.rows).toHaveLength(2);
    expect(new Set(sameNameRows.rows.map((row) => String(row.telegram_id)))).toEqual(
      new Set(["700021", "700022"]),
    );
  } finally {
    await client.end();
  }
});
