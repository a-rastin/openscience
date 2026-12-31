import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox, startOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

async function waitFor<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`condition not reached; last=${JSON.stringify(last)}`);
}

test("Concurrent refund evidence cannot overwrite an active in-flight refund claim", async () => {
  const state = readHarnessState();
  const sender = "980805";
  const reference = "refund-concurrency-980805";
  const effectKey = "refund:980805";
  const chargeId = "charge-980805";
  const fixedNow = "2027-01-01T17:00:00Z";
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const control = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
    };
    const setClock = async (now: string) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/clock`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ now }),
        },
      );
      expect(response.status).toBe(200);
    };
    const setTelegram = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/telegram`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
    };

    await control({});
    await setClock(fixedNow);
    const started = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `Customer ${sender}`,
        chat_type: "private",
        kind: "message",
        text: "/start",
      }),
    });
    expect(started.status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version)
       VALUES ($1, $2, 'Concurrent refund thesis', 'Researcher', 'awaiting_review', 'thesis', 1)`,
      [customer.rows[0].id, reference],
    );
    const example = await runOutbox([
      "example",
      "--work-type",
      "refund",
      "--effect-key",
      effectKey,
      "--target-version",
      "1",
      "--order-reference",
      reference,
      "--new-title",
      "Concurrent refund thesis",
      "--payload",
      JSON.stringify({
        telegram_id: Number(sender),
        portions: [
          {
            portion_key: chargeId,
            telegram_payment_charge_id: chargeId,
            amount: 425,
          },
        ],
      }),
    ]);
    expect(example.code, example.stderr).toBe(0);
    const workId = JSON.parse(example.stdout).work_id as number;

    await setTelegram({ mode: "drop_after_act" });
    const timedOut = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(timedOut.code, timedOut.stderr).toBe(0);
    const uncertain = await client.query(
      `SELECT status FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(uncertain.rows[0].status).toBe("uncertain");

    await setClock("2027-01-01T17:00:05Z");
    await setTelegram({
      mode: "success",
      sendDelayMs: 2000,
      starTransactions: [
        {
          id: chargeId,
          amount: 425,
          date: 1798722000,
          source: { type: "user" },
        },
      ],
    });
    const inFlightWorker = startOutbox(["worker", "--work-id", String(workId)]);
    await waitFor(
      async () => {
        const result = await client.query(
          `SELECT status FROM outbox_refundportion WHERE work_id = $1`,
          [workId],
        );
        return result.rows[0]?.status as string | undefined;
      },
      (status) => status === "in_flight",
    );
    const staleEvidence = await runOutbox([
      "refund-evidence",
      "--work-id",
      String(workId),
      "--portion-key",
      chargeId,
      "--outcome",
      "unsuccessful",
    ]);
    expect(staleEvidence.code, staleEvidence.stderr).toBe(0);
    const finished = await inFlightWorker.done;
    expect(finished.code, finished.stderr).toBe(0);

    const work = await client.query(
      `SELECT status, claim_token, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(work.rows[0].status).toBe("completed");
    expect(work.rows[0].claim_token).toBeNull();
    expect(work.rows[0].completed_at).not.toBeNull();
    const portion = await client.query(
      `SELECT status, evidence FROM outbox_refundportion WHERE work_id = $1`,
      [workId],
    );
    expect(portion.rows[0].status).toBe("completed");
    expect(portion.rows[0].evidence.state).toBe("succeeded");
  } finally {
    await client.end();
  }
}, 30_000);

test("Two reconciliation workers with a delayed Telegram response cannot overwrite an in-flight refund", async () => {
  const state = readHarnessState();
  const sender = "980806";
  const reference = "refund-two-workers-980806";
  const effectKey = "refund:980806";
  const chargeId = "charge-980806";
  const fixedNow = "2027-01-01T18:00:00Z";
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const control = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
    };
    const setClock = async (now: string) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/clock`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ now }),
        },
      );
      expect(response.status).toBe(200);
    };
    const setTelegram = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/telegram`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
    };
    const controlState = async () =>
      (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();

    await control({});
    await setClock(fixedNow);
    const started = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `Customer ${sender}`,
        chat_type: "private",
        kind: "message",
        text: "/start",
      }),
    });
    expect(started.status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version)
       VALUES ($1, $2, 'Two reconciliation workers thesis', 'Researcher', 'awaiting_review', 'thesis', 1)`,
      [customer.rows[0].id, reference],
    );
    const example = await runOutbox([
      "example",
      "--work-type",
      "refund",
      "--effect-key",
      effectKey,
      "--target-version",
      "1",
      "--order-reference",
      reference,
      "--new-title",
      "Two reconciliation workers thesis",
      "--payload",
      JSON.stringify({
        telegram_id: Number(sender),
        portions: [
          {
            portion_key: chargeId,
            telegram_payment_charge_id: chargeId,
            amount: 425,
          },
        ],
      }),
    ]);
    expect(example.code, example.stderr).toBe(0);
    const workId = JSON.parse(example.stdout).work_id as number;

    await setTelegram({ mode: "drop_after_act" });
    const timedOut = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(timedOut.code, timedOut.stderr).toBe(0);

    const firstRunAt = "2027-01-01T18:00:05Z";
    await setClock(firstRunAt);
    await setTelegram({
      mode: "success",
      starTransactions: [
        {
          id: chargeId,
          amount: 425,
          date: 1798722000,
          source: { type: "user" },
        },
      ],
      starTransactionDelaysMs: [3000, 0],
    });
    const delayedWorker = startOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    await waitFor(
      async () => await controlState(),
      (value) => Number(value.starTransactionsInFlight ?? 0) >= 1,
    );

    await setClock("2027-01-01T18:01:06Z");
    const secondWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(secondWorker.code, secondWorker.stderr).toBe(0);
    const delayed = await delayedWorker.done;
    expect(delayed.code, delayed.stderr).toBe(0);

    const telegram = await controlState();
    expect(telegram.refunds).toEqual([
      { userId: sender, telegramPaymentChargeId: chargeId },
      { userId: sender, telegramPaymentChargeId: chargeId },
    ]);
    expect(telegram.starTransactionCalls).toBe(2);
    const work = await client.query(
      `SELECT status, claim_token, lease_expires_at, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(work.rows[0].status).toBe("completed");
    expect(work.rows[0].claim_token).toBeNull();
    expect(work.rows[0].lease_expires_at).toBeNull();
    expect(work.rows[0].completed_at).not.toBeNull();
    const portion = await client.query(
      `SELECT status, evidence FROM outbox_refundportion WHERE work_id = $1`,
      [workId],
    );
    expect(portion.rows[0].status).toBe("completed");
    expect(portion.rows[0].evidence.state).toBe("succeeded");
  } finally {
    await client.end();
  }
}, 30_000);
