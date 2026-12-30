import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Competing reservations and Manager debits lock credit without making available negative", async () => {
  const state = readHarnessState();
  const senderA = "95050501";
  const senderB = "95050502";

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

  const openWallet = async (senderId: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "message",
        display_name: `مشتری ${senderId}`,
        text: "/wallet",
        chat_type: "private",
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
        [senderA]: { status: "member" },
        [senderB]: { status: "member" },
      },
    });
    for (const senderId of [senderA, senderB]) {
      expect((await openWallet(senderId)).status).toBe(200);
      const customer = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [senderId],
      );
      const customerId = customer.rows[0].id as number;
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, 180, $3::jsonb, NOW())
         RETURNING id::int AS id`,
        [customerId, `discount:CREDIT180-${senderId}`, JSON.stringify([])],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, 180, NOW())`,
        [customerId, grant.rows[0].id],
      );
    }

    const reserve = (senderId: string, attempt: string) => {
      const result = runOutbox([
        "wallet-reserve",
        "--payload",
        JSON.stringify({
          telegram_id: senderId,
          attempt_reference: attempt,
          kind: "deposit",
          offering: "thesis",
          amount_due: 120,
        }),
      ]);
      return result.then((completed) => {
        expect(completed.code, completed.stderr).toBe(0);
        return JSON.parse(completed.stdout) as {
          allocations: Array<{ grant_id: number; amount: number }>;
          credit_applied: number;
          stars_due: number;
        };
      });
    };

    const [firstReservation, secondReservation] = await Promise.all([
      reserve(senderA, `attempt-${senderA}-a`),
      reserve(senderA, `attempt-${senderA}-b`),
    ]);
    expect(
      [firstReservation.stars_due, secondReservation.stars_due].sort(
        (left, right) => left - right,
      ),
    ).toEqual([0, 60]);
    const competing = await client.query(
      `SELECT COALESCE(SUM(a.amount), 0)::int AS allocated,
              COALESCE(SUM(CASE WHEN a.status = 'allocated' THEN a.amount ELSE 0 END), 0)::int AS active
       FROM wallet_walletallocation a
       JOIN wallet_walletgrant g ON g.id = a.grant_id
       JOIN access_customer c ON c.id = g.customer_id
       WHERE c.telegram_id = $1`,
      [senderA],
    );
    expect(competing.rows[0]).toEqual({ allocated: 180, active: 180 });
    const walletA = await openWallet(senderA);
    expect(walletA.body).toMatchObject({
      view: "wallet",
      balance: { available: 0, allocated: 180 },
    });

    const customerB = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderB],
    );
    const customerBId = customerB.rows[0].id as number;
    const adjustPath = `/admin/access/customer/${customerBId}/adjust-wallet/`;
    const session = await createManagerSession("manager-95050502");
    const page = await fetchAdminPage(state, adjustPath, session);
    expect(page.status, page.html.slice(0, 500)).toBe(200);

    const [debit, reservation] = await Promise.all([
      postAdminForm(state, adjustPath, session, page, {
        operation: "debit",
        amount: "61",
        reason: "اصلاح موجودی",
        expected_version: "0",
        correlation_key: "race-debit-95050502",
      }),
      reserve(senderB, `attempt-${senderB}`),
    ]);

    const allocationsB = await client.query(
      `SELECT a.amount
       FROM wallet_walletallocation a
       JOIN wallet_walletgrant g ON g.id = a.grant_id
       WHERE g.customer_id = $1 AND a.attempt_reference = $2
       ORDER BY a.id`,
      [customerBId, `attempt-${senderB}`],
    );
    const ledgerB = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerBId],
    );
    const walletB = await openWallet(senderB);
    expect(walletB.status).toBe(200);
    if (debit.status === 409) {
      expect(allocationsB.rows.map((row) => row.amount)).toEqual([120]);
      expect(ledgerB.rows.map((row) => row.amount)).toEqual([180]);
      expect(reservation.stars_due).toBe(0);
      expect(walletB.body).toMatchObject({
        balance: { available: 60, allocated: 120 },
      });
    } else if (debit.status === 302) {
      expect(allocationsB.rows.map((row) => row.amount)).toEqual([119]);
      expect(ledgerB.rows.map((row) => row.amount)).toEqual([180, -61]);
      expect(reservation.stars_due).toBe(1);
      expect(walletB.body).toMatchObject({
        balance: { available: 0, allocated: 119 },
      });
    } else {
      throw new Error(`unexpected debit status ${debit.status}: ${debit.html}`);
    }
  } finally {
    await client.end();
  }
}, 60_000);
