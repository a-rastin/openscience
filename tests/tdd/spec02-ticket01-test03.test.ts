import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("After a restart an interrupted update finishes before a later same-Customer update while another Customer can finish first", async () => {
  const state = readHarnessState();
  const customerA = "820103";
  const customerB = "820104";
  const referenceA1 = "opaque-order-820103-a1";
  const referenceA2 = "opaque-order-820103-a2";
  const referenceB1 = "opaque-order-820104-b1";
  const updateA1 = 200103;
  const updateB1 = 200104;
  const updateA2 = 200105;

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

  await sendUpdate(customerA, { kind: "message", text: "/start" });
  await sendUpdate(customerB, { kind: "message", text: "/start" });

  const connection = {
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  };
  const client = new pg.Client(connection);
  const lockClient = new pg.Client(connection);
  await client.connect();
  await lockClient.connect();
  try {
    const rowA = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerA],
    );
    const rowB = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerB],
    );
    expect(rowA.rows).toHaveLength(1);
    expect(rowB.rows).toHaveLength(1);
    for (const [customerId, reference] of [
      [rowA.rows[0].id, referenceA1],
      [rowA.rows[0].id, referenceA2],
      [rowB.rows[0].id, referenceB1],
    ]) {
      await client.query(
        "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [customerId, reference, `عنوان ${reference}`, "", "awaiting_review", "thesis_proposal", 1],
      );
    }

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE reference = $1 FOR UPDATE",
      [referenceA1],
    );

    const firstRequest = sendUpdate(customerA, {
      update_id: updateA1,
      kind: "callback",
      text: `edit_title:${referenceA1}:1`,
      title: `عنوان ویرایش‌شده ${referenceA1}`,
    }).catch((error) => ({ error }));

    const deadline = Date.now() + 10_000;
    let pendingA1 = false;
    while (Date.now() < deadline) {
      const inbox = await client.query(
        "SELECT completed_at FROM access_updateinbox WHERE update_id = $1",
        [updateA1],
      );
      if (inbox.rows.length === 1 && inbox.rows[0].completed_at === null) {
        pendingA1 = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(pendingA1).toBe(true);

    const otherCustomer = await sendUpdate(customerB, {
      update_id: updateB1,
      kind: "callback",
      text: `edit_title:${referenceB1}:1`,
      title: `عنوان ویرایش‌شده ${referenceB1}`,
    });
    expect(otherCustomer.status).toBe(200);
    expect(otherCustomer.body).toMatchObject({
      order: { reference: referenceB1, version: 2 },
    });

    const laterSameCustomer = await sendUpdate(customerA, {
      update_id: updateA2,
      kind: "callback",
      text: `edit_title:${referenceA2}:1`,
      title: `عنوان ویرایش‌شده ${referenceA2}`,
    });
    expect(laterSameCustomer.status).toBe(202);
    expect(laterSameCustomer.body).toMatchObject({
      status: "pending",
      update_id: updateA2,
    });
    const untouchedA2 = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [referenceA2],
    );
    expect(untouchedA2.rows).toEqual([
      { title: `عنوان ${referenceA2}`, version: 1 },
    ]);

    const restartResponse = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restartResponse.status).toBe(200);
    await firstRequest;
    await lockClient.query("ROLLBACK");

    const resumedA1 = await sendUpdate(customerA, {
      update_id: updateA1,
      kind: "callback",
      text: `edit_title:${referenceA1}:1`,
      title: `عنوان ویرایش‌شده ${referenceA1}`,
    });
    expect(resumedA1.status).toBe(200);
    expect(resumedA1.body).toMatchObject({
      order: { reference: referenceA1, version: 2 },
    });

    const resumedA2 = await sendUpdate(customerA, {
      update_id: updateA2,
      kind: "callback",
      text: `edit_title:${referenceA2}:1`,
      title: `عنوان ویرایش‌شده ${referenceA2}`,
    });
    expect(resumedA2.status).toBe(200);
    expect(resumedA2.body).toMatchObject({
      order: { reference: referenceA2, version: 2 },
    });

    const redeliveredB1 = await sendUpdate(customerB, {
      update_id: updateB1,
      kind: "callback",
      text: `edit_title:${referenceB1}:1`,
      title: `عنوان ویرایش‌شده ${referenceB1}`,
    });
    expect(redeliveredB1.status).toBe(200);
    expect(redeliveredB1.body).toEqual(otherCustomer.body);

    const orders = await client.query(
      "SELECT reference, version FROM orders_order WHERE reference = ANY($1) ORDER BY reference",
      [[referenceA1, referenceA2, referenceB1]],
    );
    expect(orders.rows).toEqual([
      { reference: referenceA1, version: 2 },
      { reference: referenceA2, version: 2 },
      { reference: referenceB1, version: 2 },
    ]);
    const inbox = await client.query(
      "SELECT update_id, completed_at FROM access_updateinbox WHERE update_id = ANY($1) ORDER BY update_id",
      [[updateA1, updateA2, updateB1]],
    );
    expect(inbox.rows.map((row) => String(row.update_id))).toEqual([
      String(updateA1),
      String(updateB1),
      String(updateA2),
    ]);
    expect(inbox.rows.every((row) => row.completed_at !== null)).toBe(true);
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
});
