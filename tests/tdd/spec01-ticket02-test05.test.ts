import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Membership denial and timeout still route incoming payment evidence and pending refund requests", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const senderId = "705001";
  const displayName = "مشتری 705001";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (payload: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({ display_name: displayName, ...payload }),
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
  const readCustomer = async () => {
    const result = await client.query(
      "SELECT id, telegram_id, display_name, created_at FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0];
  };

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    const initial = await sendUpdate({ kind: "message", text: "/start" });
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual(acknowledgement);
    const customerBeforeFailure = await readCustomer();

    const failures = [
      {
        membership: { status: "left" },
        protectedStatus: 403,
        reason: "channel_membership_required",
      },
      {
        membership: { mode: "timeout" },
        protectedStatus: 503,
        reason: "membership_check_unavailable",
      },
    ];

    for (const failure of failures) {
      await control("PUT", { memberships: { [senderId]: failure.membership } });

      // The membership failure is real: a protected interaction is rejected.
      const protectedView = await sendUpdate({
        kind: "callback",
        text: "protected_view:pending_refund",
      });
      expect(protectedView.status).toBe(failure.protectedStatus);
      expect(protectedView.body).toMatchObject({ reason: failure.reason });

      const paymentEvidence = await sendUpdate({
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-order-705001",
        telegram_payment_charge_id: "charge-705001",
      });
      expect(paymentEvidence.status).toBe(200);
      expect(paymentEvidence.body).toEqual(acknowledgement);

      const pendingRefund = await sendUpdate({
        kind: "refund_request",
        refund_id: "refund-705001",
        telegram_payment_charge_id: "charge-705001",
      });
      expect(pendingRefund.status).toBe(200);
      expect(pendingRefund.body).toEqual(acknowledgement);

      expect(await readCustomer()).toEqual(customerBeforeFailure);
    }
  } finally {
    await client.end();
  }
});
