import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Invitation and statistics views check membership each time and derive the Customer from the sender", async () => {
  const state = readHarnessState();
  const customerA = "970301";
  const customerB = "970302";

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
    updateId?: number,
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
        ...(updateId === undefined ? {} : { update_id: updateId }),
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const assertNoInvitationDetails = (body: Record<string, unknown>) => {
    expect(body).not.toHaveProperty("view");
    expect(body).not.toHaveProperty("link");
    expect(body).not.toHaveProperty("invited_customer_count");
    expect(body).not.toHaveProperty("rewards");
  };

  await control("PUT", {
    memberships: {
      [customerA]: { status: "member" },
      [customerB]: { status: "member" },
    },
  });
  for (const sender of [customerA, customerB]) {
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
  }

  const invitationA = await sendUpdate(customerA, {
    kind: "callback",
    text: "view:invitations",
  });
  expect(invitationA.status).toBe(200);
  const linkA = invitationA.body.link as string;
  expect(linkA).toContain("?start=");

  const replayId = 9703011;
  const storedReplay = await sendUpdate(
    customerA,
    { kind: "callback", text: "view:invitations" },
    replayId,
  );
  expect(storedReplay.status).toBe(200);
  expect(storedReplay.body.link).toBe(linkA);

  await control("PUT", {
    memberships: {
      [customerA]: { status: "left" },
      [customerB]: { status: "member" },
    },
  });
  for (const view of ["invitations", "statistics"]) {
    const denied = await sendUpdate(customerA, {
      kind: "callback",
      text: `view:${view}`,
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    assertNoInvitationDetails(denied.body);
  }
  const replayDenied = await sendUpdate(
    customerA,
    { kind: "callback", text: "view:invitations" },
    replayId,
  );
  expect(replayDenied.status).toBe(403);
  expect(replayDenied.body).not.toHaveProperty("link");

  await control("PUT", {
    memberships: {
      [customerA]: { status: "restricted", is_member: false },
      [customerB]: { status: "member" },
    },
  });
  const restrictedDenied = await sendUpdate(customerA, {
    kind: "callback",
    text: "view:statistics",
  });
  expect(restrictedDenied.status).toBe(403);
  assertNoInvitationDetails(restrictedDenied.body);

  await control("PUT", {
    memberships: {
      [customerA]: { mode: "timeout" },
      [customerB]: { status: "member" },
    },
  });
  for (const view of ["invitations", "statistics"]) {
    const unavailable = await sendUpdate(customerA, {
      kind: "callback",
      text: `view:${view}`,
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toMatchObject({
      reason: "membership_check_unavailable",
      action: "retry_membership_check",
    });
    assertNoInvitationDetails(unavailable.body);
  }

  await control("PUT", {
    memberships: {
      [customerA]: { status: "member" },
      [customerB]: { status: "member" },
    },
  });
  const restoredReplay = await sendUpdate(
    customerA,
    { kind: "callback", text: "view:invitations" },
    replayId,
  );
  expect(restoredReplay.status).toBe(200);
  expect(restoredReplay.body.link).toBe(linkA);

  const impersonated = await sendUpdate(customerB, {
    kind: "callback",
    text: "view:invitations",
    telegram_id: customerA,
    customer_id: 1,
  });
  expect(impersonated.status).toBe(200);
  const linkB = impersonated.body.link as string;
  expect(linkB).not.toBe(linkA);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const rows = await client.query(
      `SELECT c.telegram_id::text AS telegram_id, l.token
       FROM referrals_invitationlink l
       JOIN access_customer c ON c.id = l.customer_id
       WHERE c.telegram_id = ANY($1::bigint[])
       ORDER BY c.telegram_id`,
      [[customerA, customerB]],
    );
    expect(rows.rows).toEqual([
      {
        telegram_id: customerA,
        token: new URL(linkA).searchParams.get("start"),
      },
      {
        telegram_id: customerB,
        token: new URL(linkB).searchParams.get("start"),
      },
    ]);
  } finally {
    await client.end();
  }
});
