import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Price Offer resolves standard and Rush from stored offering and Degree including Degree-less offerings", async () => {
  const state = readHarnessState();
  const senderId = "930511";
  const displayName = "مشتری 930511";
  const thesisProposalReference = "opaque-order-930511-thesis-proposal";
  const proposalEditingReference = "opaque-order-930511-proposal-editing";
  const persian = /[\u0600-\u06FF]/;

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
  });
  expect(control.status).toBe(200);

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
        kind: "callback",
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

  try {
    const started = await sendUpdate({ kind: "message", text: "/start" });
    expect(started.status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const degrees = await client.query(
      "SELECT id::int AS id FROM catalog_degree WHERE key = $1",
      ["masters"],
    );
    const mastersDegreeId = degrees.rows[0].id as number;

    await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, degree_id)
       VALUES
         ($1, $2, $3, $4, 'thesis_proposal', 'intake', TRUE, $5),
         ($1, $6, $7, $4, 'proposal_editing', 'intake', TRUE, NULL)`,
      [
        customerId,
        thesisProposalReference,
        "پروپوزال پایان‌نامه کارشناسی ارشد",
        "پژوهشگر",
        mastersDegreeId,
        proposalEditingReference,
        "پروپوزال ویرایشی",
      ],
    );

    const thesisProposal = await sendUpdate({
      text: `price_offer:${thesisProposalReference}`,
    });
    expect(thesisProposal.status).toBe(200);
    expect(thesisProposal.body).toMatchObject({
      view: "price_offer",
      message: expect.stringMatching(persian),
      price_offer: {
        order_reference: thesisProposalReference,
        standard: { total: 700, days: 7 },
        rush: { total: 850, days: 3 },
      },
    });
    expect(thesisProposal.body.message).toMatch(
      /عادی[^\n]*700[^\n]*7[^\n]*/,
    );
    expect(thesisProposal.body.message).toMatch(
      /فوری[^\n]*850[^\n]*3[^\n]*/,
    );
    expect(thesisProposal.body.message).toContain("کارشناسی ارشد");
    expect(thesisProposal.body.message).toContain("استار");
    expect(thesisProposal.body.message).toContain("روز");

    const proposalEditing = await sendUpdate({
      text: `price_offer:${proposalEditingReference}`,
    });
    expect(proposalEditing.status).toBe(200);
    expect(proposalEditing.body).toMatchObject({
      view: "price_offer",
      message: expect.stringMatching(persian),
      price_offer: {
        order_reference: proposalEditingReference,
        standard: { total: 800, days: 7 },
        rush: { total: 950, days: 3 },
      },
    });
    expect(proposalEditing.body.message).toMatch(
      /عادی[^\n]*800[^\n]*7[^\n]*/,
    );
    expect(proposalEditing.body.message).toMatch(
      /فوری[^\n]*950[^\n]*3[^\n]*/,
    );

    const stored = await client.query(
      `SELECT o.reference, p.standard_total, p.standard_days, p.rush_total, p.rush_days
       FROM quotes_priceoffer p
       JOIN orders_order o ON o.id = p.order_id
       WHERE o.reference = ANY($1)
       ORDER BY o.reference`,
      [[thesisProposalReference, proposalEditingReference]],
    );
    expect(stored.rows).toEqual([
      {
        reference: proposalEditingReference,
        standard_total: 800,
        standard_days: 7,
        rush_total: 950,
        rush_days: 3,
      },
      {
        reference: thesisProposalReference,
        standard_total: 700,
        standard_days: 7,
        rush_total: 850,
        rush_days: 3,
      },
    ]);
  } finally {
    await client.end();
  }
});
