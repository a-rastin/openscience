import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const OFFERING_TITLES = [
  "نگارش پروپوزال پایان\u200cنامه",
  "نگارش پروپوزال طرح تحقیقاتی",
  "ویرایش پروپوزال نوشته شده",
  "نگارش پایان\u200cنامه",
  "ویرایش پایان\u200cنامه نوشته شده",
  "نگارش مقاله بر اساس پایان\u200cنامه یا طرح تحقیقاتی",
];

const DEGREE_TITLES = [
  "دکتری فوق تخصصی بالینی",
  "دکتری تخصصی بالینی",
  "دکتری حرفه\u200cای",
  "PhD",
  "کارشناسی ارشد",
];

test("A member opening prices sees all six offerings in Persian with standard and Rush totals and durations", async () => {
  const state = readHarnessState();
  const senderId = "930101";
  const displayName = "مشتری 930101";
  const persian = /[\u0600-\u06FF]/;

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  const relatedRecordCounts = async () => {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const orders = await client.query(
      "SELECT count(*)::int AS count FROM orders_order WHERE customer_id = $1",
      [customerId],
    );
    const tables = await client.query(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public'
         AND (tablename ILIKE '%price%offer%' OR tablename ILIKE '%quote%')`,
    );
    const tableCounts: Record<string, number> = {};
    for (const row of tables.rows) {
      const count = await client.query(
        `SELECT count(*)::int AS count FROM "${row.tablename}"`,
      );
      tableCounts[row.tablename] = count.rows[0].count;
    }
    return { orders: orders.rows[0].count as number, tableCounts };
  };

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });

    const before = await sendUpdate({
      kind: "message",
      text: "سلام",
    });
    expect(before.status).toBe(200);
    const countsBefore = await relatedRecordCounts();

    const command = await sendUpdate({ kind: "message", text: "/price" });
    expect(command.status).toBe(200);
    expect(command.body).toMatchObject({
      view: "prices",
      message: expect.stringMatching(persian),
    });
    const message = command.body.message as string;
    for (const title of OFFERING_TITLES) {
      expect(message).toContain(title);
    }
    for (const degree of DEGREE_TITLES) {
      expect(message).toContain(degree);
    }
    expect(message).toMatch(/کارشناسی ارشد[^\n]*2,500[^\n]*21[^\n]*3,300[^\n]*7/);
    expect(message).toContain("استار");
    expect(message).toContain("روز");

    const callback = await sendUpdate({
      kind: "callback",
      text: "view:prices",
    });
    expect(callback.status).toBe(200);
    expect(callback.body).toMatchObject({
      view: "prices",
      message: expect.stringMatching(persian),
    });
    expect(callback.body.message as string).toContain("2,500");

    const countsAfterBrowse = await relatedRecordCounts();
    expect(countsAfterBrowse).toEqual(countsBefore);

    await control("PUT", { memberships: { [senderId]: { status: "left" } } });
    const denied = await sendUpdate({ kind: "message", text: "/price" });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    expect(denied.body).not.toHaveProperty("view");
    expect(denied.body).not.toHaveProperty("buttons");
    expect(JSON.stringify(denied.body)).not.toContain("نگارش پایان\u200cنامه");
    expect(await relatedRecordCounts()).toEqual(countsBefore);
  } finally {
    await client.end();
  }
});
