import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision fee checkout rejects free settled inaccessible and mismatched requests and shares the active attempt guard", async () => {
  const state = readHarnessState();
  const ownerSender = "966201";
  const foreignSender = "966202";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    sender: string,
    body: Record<string, unknown>,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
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

  try {
    await control("PUT", {
      memberships: {
        [ownerSender]: { status: "member" },
        [foreignSender]: { status: "member" },
      },
    });
    for (const sender of [ownerSender, foreignSender]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const customerIdFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const ownerId = await customerIdFor(ownerSender);
    const foreignId = await customerIdFor(foreignSender);

    const seedRevision = async (
      customerId: number,
      reference: string,
      fee: number,
      status: string,
      feeSettledAt: string | null = null,
    ) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'thesis_writing',
                 'delivered', TRUE)
         RETURNING id::int AS id`,
        [customerId, `order-${reference}`],
      );
      const revision = await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, fee_settled_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id::int AS id`,
        [order.rows[0].id, reference, fee, status, feeSettledAt],
      );
      return revision.rows[0].id as number;
    };

    const attemptsFor = async (customerId: number) =>
      (
        await client.query(
          `SELECT count(*)::int AS count FROM payments_paymentattempt
           WHERE customer_id = $1`,
          [customerId],
        )
      ).rows[0].count as number;

    const freeRef = "revision-fee-free";
    await seedRevision(ownerId, freeRef, 0, "awaiting_confirmation");
    const free = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${freeRef}`,
    });
    expect(free.status).toBe(409);
    expect(free.body).toMatchObject({ reason: "revision_fee_not_required" });

    const settledRef = "revision-fee-settled";
    await seedRevision(
      ownerId,
      settledRef,
      100,
      "awaiting_confirmation",
      "2026-12-20T09:00:00Z",
    );
    const settled = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${settledRef}`,
    });
    expect(settled.status).toBe(409);
    expect(settled.body).toMatchObject({ reason: "revision_fee_already_paid" });

    const foreignRef = "revision-fee-foreign";
    await seedRevision(foreignId, foreignRef, 100, "awaiting_fee");
    const foreign = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${foreignRef}`,
    });
    expect(foreign.status).toBe(404);
    expect(foreign.body).toMatchObject({ reason: "revision_not_found" });
    expect(JSON.stringify(foreign.body)).not.toContain(foreignRef);

    const payableRef = "revision-fee-payable";
    await seedRevision(ownerId, payableRef, 100, "awaiting_fee");
    const mismatchedBody = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableRef}`,
      amount: 99,
    });
    expect(mismatchedBody.status).toBe(400);
    expect(mismatchedBody.body).toMatchObject({ reason: "amount_mismatch" });
    const mismatchedAction = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableRef}:99`,
    });
    expect(mismatchedAction.status).toBe(400);
    expect(mismatchedAction.body).toMatchObject({ reason: "amount_mismatch" });
    expect(await attemptsFor(ownerId)).toBe(0);

    const started = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableRef}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const blockedTopUp = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(blockedTopUp.status).toBe(409);
    expect(blockedTopUp.body).toMatchObject({
      reason: "active_attempt_exists",
      action: "resume_active_attempt",
      active_attempt: {
        reference: attemptReference,
        purpose: "revision_fee",
      },
    });

    const cancelled = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:cancel:${attemptReference}`,
    });
    expect(cancelled.status).toBe(200);
    const topUp = await sendUpdate(ownerSender, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(topUp.status).toBe(200);
    const topUpReference = topUp.body.attempt.reference as string;
    const blockedRevision = await sendUpdate(ownerSender, {
      kind: "callback",
      text: `pay:revision_fee:${payableRef}`,
    });
    expect(blockedRevision.status).toBe(409);
    expect(blockedRevision.body).toMatchObject({
      reason: "active_attempt_exists",
      action: "resume_active_attempt",
      active_attempt: {
        reference: topUpReference,
        purpose: "top_up",
      },
    });
    expect(await attemptsFor(ownerId)).toBe(2);
  } finally {
    await client.end();
  }
}, 30_000);
