import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Refund evidence closes completed portions without another call and only confirmed failure reopens an unresolved portion", async () => {
  const state = readHarnessState();
  const customerId = "840705";
  const referenceA = "opaque-order-840705-a";
  const referenceB = "opaque-order-840705-b";
  const effectKeyA = "refund:840705:a";
  const effectKeyB = "refund:840705:b";
  const fixedNow = "2027-01-01T14:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  const setTelegram = (body: Record<string, unknown>) =>
    fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-840705",
    },
    body: JSON.stringify({
      display_name: `مشتری ${customerId}`,
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(response.status).toBe(200);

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
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    for (const reference of [referenceA, referenceB]) {
      await client.query(
        "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [
          customer.rows[0].id,
          reference,
          "عنوان اولیه 840705",
          "",
          "awaiting_review",
          "thesis_proposal",
          1,
        ],
      );
    }
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%840705%'",
    );

    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    const dispatch = () =>
      runOutbox(["dispatch", "--queue-url", queueUrl, "--lease-seconds", "60"]);
    const clearQueue = () =>
      fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clear: true }),
      });
    const createRefundWork = async (
      effectKey: string,
      reference: string,
      portions: Array<{ portion_key: string; telegram_payment_charge_id: string }>,
    ) => {
      const result = await runOutbox([
        "example",
        "--work-type",
        "refund",
        "--effect-key",
        effectKey,
        "--target-version",
        "2",
        "--order-reference",
        reference,
        "--new-title",
        "عنوان بازگشت 840705",
        "--payload",
        JSON.stringify({
          telegram_id: Number(customerId),
          portions,
        }),
      ]);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout).work_id as number;
    };
    const portionRows = async (workId: number) =>
      (
        await client.query(
          "SELECT portion_key, status, evidence FROM outbox_refundportion WHERE work_id = $1 ORDER BY id",
          [workId],
        )
      ).rows;

    const workA = await createRefundWork(effectKeyA, referenceA, [
      { portion_key: "portion-a", telegram_payment_charge_id: "charge-a" },
      { portion_key: "portion-b", telegram_payment_charge_id: "charge-b" },
    ]);
    expect(
      (
        await setTelegram({
          mode: "sequence",
          sequence: ["success", "drop_after_act"],
        })
      ).status,
    ).toBe(200);
    expect((await dispatch()).code).toBe(0);
    const workerA = await runOutbox(["worker", "--work-id", String(workA)]);
    expect(workerA.code, workerA.stderr).toBe(0);
    let telegram = await controlState();
    expect(telegram.refunds).toHaveLength(2);

    let portions = await portionRows(workA);
    expect(portions[0]).toMatchObject({
      portion_key: "portion-a",
      status: "completed",
    });
    expect(portions[1]).toMatchObject({
      portion_key: "portion-b",
      status: "uncertain",
    });
    const completedPortionAEvidence = portions[0].evidence;
    const workARow = await client.query(
      "SELECT status, attempt_count, outcome FROM outbox_outboxwork WHERE id = $1",
      [workA],
    );
    expect(workARow.rows[0].status).toBe("uncertain");
    expect(workARow.rows[0].attempt_count).toBe(1);
    expect(workARow.rows[0].outcome).toMatchObject({ state: "uncertain" });

    const evidenceCompleted = await runOutbox([
      "refund-evidence",
      "--work-id",
      String(workA),
      "--portion-key",
      "portion-b",
      "--outcome",
      "completed",
    ]);
    expect(evidenceCompleted.code, evidenceCompleted.stderr).toBe(0);
    portions = await portionRows(workA);
    expect(portions[0]).toMatchObject({
      portion_key: "portion-a",
      status: "completed",
      evidence: completedPortionAEvidence,
    });
    expect(portions[1]).toMatchObject({
      portion_key: "portion-b",
      status: "completed",
    });
    const closedA = await client.query(
      "SELECT status, attempt_count, completed_at, outcome FROM outbox_outboxwork WHERE id = $1",
      [workA],
    );
    expect(closedA.rows[0].status).toBe("completed");
    expect(closedA.rows[0].attempt_count).toBe(1);
    expect(new Date(closedA.rows[0].completed_at).toISOString()).toBe(
      new Date(fixedNow).toISOString(),
    );
    expect(closedA.rows[0].outcome).toMatchObject({ state: "succeeded" });

    const replayA = await runOutbox(["worker", "--work-id", String(workA)]);
    expect(replayA.code, replayA.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toHaveLength(2);

    const keepCompletedClosed = await runOutbox([
      "refund-evidence",
      "--work-id",
      String(workA),
      "--portion-key",
      "portion-a",
      "--outcome",
      "unsuccessful",
    ]);
    expect(keepCompletedClosed.code, keepCompletedClosed.stderr).toBe(0);
    portions = await portionRows(workA);
    expect(portions[0]).toMatchObject({
      portion_key: "portion-a",
      status: "completed",
      evidence: completedPortionAEvidence,
    });

    const workB = await createRefundWork(effectKeyB, referenceB, [
      { portion_key: "portion-c", telegram_payment_charge_id: "charge-c" },
      { portion_key: "portion-d", telegram_payment_charge_id: "charge-d" },
    ]);
    expect(
      (
        await setTelegram({
          mode: "sequence",
          sequence: ["success", "drop_after_act"],
        })
      ).status,
    ).toBe(200);
    await clearQueue();
    expect((await dispatch()).code).toBe(0);
    const workerB = await runOutbox(["worker", "--work-id", String(workB)]);
    expect(workerB.code, workerB.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toHaveLength(4);
    expect(telegram.refunds.slice(2)).toEqual([
      { userId: customerId, telegramPaymentChargeId: "charge-c" },
      { userId: customerId, telegramPaymentChargeId: "charge-d" },
    ]);

    portions = await portionRows(workB);
    expect(portions[0]).toMatchObject({
      portion_key: "portion-c",
      status: "completed",
    });
    expect(portions[1]).toMatchObject({
      portion_key: "portion-d",
      status: "uncertain",
    });
    const completedPortionCEvidence = portions[0].evidence;

    const evidenceUnsuccessful = await runOutbox([
      "refund-evidence",
      "--work-id",
      String(workB),
      "--portion-key",
      "portion-d",
      "--outcome",
      "unsuccessful",
    ]);
    expect(evidenceUnsuccessful.code, evidenceUnsuccessful.stderr).toBe(0);
    portions = await portionRows(workB);
    expect(portions[0]).toMatchObject({
      portion_key: "portion-c",
      status: "completed",
      evidence: completedPortionCEvidence,
    });
    expect(portions[1]).toMatchObject({
      portion_key: "portion-d",
      status: "failed",
    });
    const reopenedB = await client.query(
      "SELECT status, outcome, failure_reason FROM outbox_outboxwork WHERE id = $1",
      [workB],
    );
    expect(reopenedB.rows[0].status).toBe("pending");
    expect(reopenedB.rows[0].outcome).toBeNull();
    expect(reopenedB.rows[0].failure_reason).toBe("refund_unsuccessful");

    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    await clearQueue();
    expect((await dispatch()).code).toBe(0);
    telegram = await controlState();
    expect(telegram.queue).toEqual([{ work_id: workB }]);
    const retryWorkerB = await runOutbox([
      "worker",
      "--work-id",
      String(workB),
    ]);
    expect(retryWorkerB.code, retryWorkerB.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toHaveLength(5);
    expect(
      telegram.refunds.filter(
        (call: { telegramPaymentChargeId: string }) =>
          call.telegramPaymentChargeId === "charge-c",
      ),
    ).toHaveLength(1);
    expect(telegram.refunds[4]).toEqual({
      userId: customerId,
      telegramPaymentChargeId: "charge-d",
    });

    portions = await portionRows(workB);
    expect(portions[0]).toMatchObject({
      portion_key: "portion-c",
      status: "completed",
      evidence: completedPortionCEvidence,
    });
    expect(portions[1]).toMatchObject({
      portion_key: "portion-d",
      status: "completed",
    });
    const completedB = await client.query(
      "SELECT status, attempt_count, completed_at, outcome FROM outbox_outboxwork WHERE id = $1",
      [workB],
    );
    expect(completedB.rows[0].status).toBe("completed");
    expect(completedB.rows[0].attempt_count).toBe(2);
    expect(new Date(completedB.rows[0].completed_at).toISOString()).toBe(
      new Date(fixedNow).toISOString(),
    );
    expect(completedB.rows[0].outcome).toMatchObject({ state: "succeeded" });
  } finally {
    await client.query(
      "DELETE FROM outbox_refundportion WHERE work_id IN (SELECT id FROM outbox_outboxwork WHERE effect_key LIKE '%840705%')",
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%840705%'",
    );
    await client.end();
    await setTelegram({ mode: "success", sequence: [] });
    await setClock(null);
  }
}, 30_000);
