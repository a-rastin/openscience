import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Changing the title, target or submitted version under the same key returns 409 without a write", async () => {
  const state = readHarnessState();
  const customerId = "830205";
  const reference = "opaque-order-830205";
  const otherReference = "opaque-order-830205-other";
  const initialTitle = "عنوان اولیه 830205";
  const otherTitle = "عنوان دوم 830205";
  const editedTitle = "عنوان ویرایش‌شده 830205";
  const changedTitle = "عنوان تغییر‌یافته 830205";
  const retryKey = "retry-830205-edit";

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
    for (const [ref, title] of [
      [reference, initialTitle],
      [otherReference, otherTitle],
    ]) {
      await client.query(
        "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [customer.rows[0].id, ref, title, "", "awaiting_review", "thesis_proposal", 1],
      );
    }

    const original = await sendUpdate({
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: editedTitle,
    });
    expect(original.status).toBe(200);
    expect(original.body).toMatchObject({
      order: { reference, title: editedTitle, version: 2 },
    });

    const variants = [
      {
        kind: "callback",
        text: `edit_title:${reference}:1`,
        title: changedTitle,
      },
      {
        kind: "callback",
        text: `edit_title:${otherReference}:1`,
        title: editedTitle,
      },
      {
        kind: "callback",
        text: `edit_title:${reference}:2`,
        title: editedTitle,
      },
    ];
    for (const variant of variants) {
      const changed = await sendUpdate(variant);
      expect(changed.status).toBe(409);
      expect(changed.body).toEqual({
        reason: "retry_key_conflict",
        action: "use_new_retry_key",
      });
    }

    const stored = await client.query(
      "SELECT reference, title, version FROM orders_order WHERE reference = ANY($1) ORDER BY reference",
      [[reference, otherReference]],
    );
    expect(stored.rows).toEqual([
      { reference: otherReference, title: otherTitle, version: 1 },
      { reference, title: editedTitle, version: 2 },
    ]);

    const retries = await client.query(
      "SELECT input, result FROM access_mutationretry WHERE retry_key = $1",
      [retryKey],
    );
    expect(retries.rows).toHaveLength(1);
    expect(retries.rows[0].input).toEqual({
      reference,
      version: 1,
      title: editedTitle,
    });
    expect(retries.rows[0].result).toEqual(original.body);
  } finally {
    await client.end();
  }
});
