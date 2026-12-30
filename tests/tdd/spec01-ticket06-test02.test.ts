import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Editable thesis proposal title action disappears after Manager Acceptance while stale edits return 409 with the latest version", async () => {
  const state = readHarnessState();
  const customerId = "709101";
  const displayName = "مشتری 709101";
  const reference = "opaque-order-709101";
  const initialTitle = "عنوان اولیه پیشنهاد 709101";
  const editedTitle = "عنوان ویرایش‌شده پیشنهاد 709101";
  const staleTitle = "عنوان کهنه 709101";
  const replayedTitle = "عنوان بازپخش 709101";
  const persian = /[\u0600-\u06FF]/;
  const acceptedAt = "2027-01-07T12:00:00+00:00";
  const dueAt = "2027-01-10T12:00:00+00:00";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (body: Record<string, unknown>, retryKey?: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        ...(retryKey ? { "Idempotency-Key": retryKey } : {}),
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const openDetail = () =>
    sendUpdate({ kind: "callback", text: `order:${reference}` });

  const editButton = (body: Record<string, unknown>) => {
    const buttons = Array.isArray(body.buttons)
      ? (body.buttons as Array<{ text?: string; action?: string }>)
      : [];
    return buttons.find(
      (button) =>
        typeof button.action === "string" &&
        button.action.startsWith("edit_title:") &&
        button.action.includes(reference),
    );
  };

  await control("PUT", {
    memberships: { [customerId]: { status: "member" } },
  });
  const started = await sendUpdate({ kind: "message", text: "/start" });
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
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4)",
      [customer.rows[0].id, reference, initialTitle, ""],
    );

    const columns = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'orders_order'",
    );
    const hasColumn = (name: string) =>
      columns.rows.some((row) => row.column_name === name);
    if (hasColumn("state")) {
      await client.query(
        "UPDATE orders_order SET state = $1 WHERE reference = $2",
        ["awaiting_review", reference],
      );
    }
    if (hasColumn("version")) {
      await client.query(
        "UPDATE orders_order SET version = $1 WHERE reference = $2",
        [1, reference],
      );
    }
    if (hasColumn("offering")) {
      await client.query(
        "UPDATE orders_order SET offering = $1 WHERE reference = $2",
        ["thesis_proposal", reference],
      );
    }

    const awaiting = await openDetail();
    expect(awaiting.status).toBe(200);
    expect(awaiting.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    const initialButton = editButton(awaiting.body);
    expect(initialButton).toBeDefined();
    expect(String(initialButton?.text)).toMatch(persian);
    expect(String(initialButton?.text)).toMatch(/ویرایش/);
    expect(String(initialButton?.text)).toMatch(/عنوان/);
    expect(initialButton?.action).toBe(`edit_title:${reference}:1`);
    expect(awaiting.body).toMatchObject({
      order: { title: initialTitle, version: 1 },
    });

    const edited = await sendUpdate({
      kind: "callback",
      text: initialButton?.action,
      title: editedTitle,
    }, "retry-709101-initial");
    expect(edited.status).toBe(200);

    const editedDetail = await openDetail();
    expect(editedDetail.status).toBe(200);
    expect(editedDetail.body).toMatchObject({
      view: "order_detail",
      order: { title: editedTitle, version: 2 },
    });
    expect(String(editedDetail.body.message)).toContain(editedTitle);
    const storedAfterEdit = await client.query(
      "SELECT title FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(storedAfterEdit.rows).toEqual([{ title: editedTitle }]);
    const currentButton = editButton(editedDetail.body);
    expect(currentButton?.action).toBe(`edit_title:${reference}:2`);

    const stale = await sendUpdate({
      kind: "callback",
      text: initialButton?.action,
      title: staleTitle,
    }, "retry-709101-stale");
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      reason: expect.any(String),
      action: expect.any(String),
      order: { title: editedTitle, version: 2 },
    });
    const storedAfterStale = await client.query(
      "SELECT title FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(storedAfterStale.rows).toEqual([{ title: editedTitle }]);

    await client.query(
      "UPDATE orders_order SET state = $1, accepted_at = $2, due_at = $3 WHERE reference = $4",
      ["accepted", acceptedAt, dueAt, reference],
    );

    const accepted = await openDetail();
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "order_detail",
      order: { title: editedTitle },
    });
    expect(editButton(accepted.body)).toBeUndefined();
    const acceptedButtons = Array.isArray(accepted.body.buttons)
      ? (accepted.body.buttons as Array<{ text?: string; action?: string }>)
      : [];
    expect(
      acceptedButtons.some(
        (button) =>
          /ویرایش/.test(String(button.text ?? "")) &&
          /عنوان/.test(String(button.text ?? "")),
      ),
    ).toBe(false);
    expect(
      acceptedButtons.some((button) =>
        String(button.action ?? "").startsWith("edit_title:"),
      ),
    ).toBe(false);

    const replay = await sendUpdate({
      kind: "callback",
      text: currentButton?.action,
      title: replayedTitle,
    }, "retry-709101-replay");
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);
    const storedAfterReplay = await client.query(
      "SELECT title FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(storedAfterReplay.rows).toEqual([{ title: editedTitle }]);
    const reopened = await openDetail();
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({
      view: "order_detail",
      order: { title: editedTitle },
    });
  } finally {
    await client.end();
  }
});
