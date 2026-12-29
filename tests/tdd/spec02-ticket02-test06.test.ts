import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Another actor or action cannot replay the original retry result", async () => {
  const state = readHarnessState();
  const actorA = "830206";
  const actorB = "830207";
  const referenceA = "opaque-order-830206";
  const referenceB = "opaque-order-830207";
  const initialTitleA = "عنوان اولیه 830206";
  const initialTitleB = "عنوان اولیه 830207";
  const editedTitleA = "عنوان ویرایش‌شده 830206";
  const editedTitleB = "عنوان ویرایش‌شده 830207";
  const sharedKey = "retry-830206-shared";

  const sendUpdate = async (
    senderId: string,
    body: Record<string, unknown>,
    retryKey: string = sharedKey,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await sendUpdate(actorA, { kind: "message", text: "/start" });
  await sendUpdate(actorB, { kind: "message", text: "/start" });

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customerA = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [actorA],
    );
    const customerB = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [actorB],
    );
    expect(customerA.rows).toHaveLength(1);
    expect(customerB.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customerA.rows[0].id, referenceA, initialTitleA, "", "awaiting_review", "thesis_proposal", 1],
    );
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customerB.rows[0].id, referenceB, initialTitleB, "", "awaiting_review", "thesis_proposal", 1],
    );

    const resultA = await sendUpdate(actorA, {
      kind: "callback",
      text: `edit_title:${referenceA}:1`,
      title: editedTitleA,
    });
    expect(resultA.status).toBe(200);
    expect(resultA.body).toMatchObject({
      order: { reference: referenceA, title: editedTitleA, version: 2 },
    });

    const replayByActorB = await sendUpdate(actorB, {
      kind: "callback",
      text: `edit_title:${referenceA}:1`,
      title: editedTitleA,
    });
    expect(replayByActorB.status).toBe(404);

    const resultB = await sendUpdate(actorB, {
      kind: "callback",
      text: `edit_title:${referenceB}:1`,
      title: editedTitleB,
    });
    expect(resultB.status).toBe(200);
    expect(resultB.body).not.toEqual(resultA.body);
    expect(resultB.body).toMatchObject({
      order: { reference: referenceB, title: editedTitleB, version: 2 },
    });

    const otherAction = await sendUpdate(actorA, {
      kind: "callback",
      text: "view:shop",
    });
    expect(otherAction.status).toBe(200);
    expect(otherAction.body).not.toEqual(resultA.body);
    expect(otherAction.body).toMatchObject({ view: "shop" });

    const stored = await client.query(
      "SELECT reference, title, version FROM orders_order WHERE reference = ANY($1) ORDER BY reference",
      [[referenceA, referenceB]],
    );
    expect(stored.rows).toEqual([
      { reference: referenceA, title: editedTitleA, version: 2 },
      { reference: referenceB, title: editedTitleB, version: 2 },
    ]);

    const retries = await client.query(
      "SELECT customer_id, action, retry_key FROM access_mutationretry WHERE retry_key = $1 ORDER BY customer_id",
      [sharedKey],
    );
    expect(retries.rows).toHaveLength(2);
    expect(retries.rows.map((row) => String(row.action))).toEqual([
      "edit_title",
      "edit_title",
    ]);
    expect(
      retries.rows.map((row) => String(row.customer_id)).sort(),
    ).toEqual(
      [String(customerA.rows[0].id), String(customerB.rows[0].id)].sort(),
    );
  } finally {
    await client.end();
  }
});
