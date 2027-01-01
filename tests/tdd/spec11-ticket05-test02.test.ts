import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A Manager issues and edits a restricted Discount Code from the dashboard while Wallet redemption rules and existing grant scope stay intact", async () => {
  const state = readHarnessState();
  const control = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const sendUpdate = async (
    senderId: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const sessionid = await createManagerSession("manager-110502");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let discountId: number | undefined;
  let expiredId: number | undefined;
  try {
    await control("/__control/restart-server?wallet=production", "POST");
    await control("/__control/clock", "PUT", { now: "2025-03-30T04:05:00Z" });
    await control("/__control", "PUT", {
      memberships: {
        "110502": { status: "member" },
        "110503": { status: "member" },
      },
    });
    expect(
      (
        await sendUpdate("110502", { kind: "message", text: "/start" }, "start-110502")
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate("110503", { kind: "message", text: "/start" }, "start-110503")
      ).status,
    ).toBe(200);

    const offerings = await client.query(
      "SELECT id::int AS id, key FROM catalog_offering WHERE key IN ('thesis', 'paper') ORDER BY key",
    );
    const ids = Object.fromEntries(
      offerings.rows.map((row) => [row.key, row.id as number]),
    ) as Record<string, number>;

    const addPath = "/admin/wallet/discountcode/add/";
    const addPage = await fetchAdminPage(state, addPath, sessionid);
    expect(addPage.status, addPage.html.slice(0, 500)).toBe(200);
    expect(addPage.html).toContain('name="correlation_key"');
    expect(addPage.html).toContain('name="reason"');
    const issued = await postAdminForm(state, addPath, sessionid, addPage, {
      code: "PROMO110502",
      amount: "80",
      scope: "selected",
      offering_scope: String(ids.thesis),
      deadline: "1404/01/10 09:00",
      version: "1",
      correlation_key: "discount-issue-110502",
      reason: "Launch promotion",
      _save: "Save",
    });
    expect(issued.status, issued.html.slice(0, 500)).toBe(302);
    const discountRow = await client.query(
      `SELECT id::int AS id, code, amount, version,
              to_char(deadline AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS deadline_utc
       FROM wallet_discountcode WHERE code = $1`,
      ["PROMO110502"],
    );
    expect(discountRow.rows).toHaveLength(1);
    discountId = discountRow.rows[0].id as number;
    expect(discountRow.rows[0]).toMatchObject({
      code: "PROMO110502",
      amount: 80,
      version: 1,
      deadline_utc: "2025-03-30T05:30:00Z",
    });
    const scope = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1`,
      [discountId],
    );
    expect(scope.rows.map((row) => row.key)).toEqual(["thesis"]);
    const issueAction = await client.query(
      `SELECT u.username, a.operation, a.target_type, a.target_id, a.reason
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["discount-issue-110502"],
    );
    expect(issueAction.rows).toEqual([
      {
        username: "manager-110502",
        operation: "issue_discount_code",
        target_type: "discount_code",
        target_id: String(discountId),
        reason: "Launch promotion",
      },
    ]);

    expect(
      (
        await sendUpdate(
          "110502",
          { kind: "message", text: "/wallet" },
          "wallet-before-110502",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          "110502",
          { text: "wallet:redeem" },
          "wallet-redeem-prompt-110502",
        )
      ).status,
    ).toBe(200);
    const redeemed = await sendUpdate(
      "110502",
      { kind: "message", text: "PROMO110502" },
      "wallet-code-110502",
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({
      view: "wallet",
      balance: { available: 80, allocated: 0 },
      redemption: { status: "confirmed", code: "PROMO110502", credit: 80 },
    });
    const grant = await client.query(
      `SELECT g.id::int AS id, g.amount, g.offering_scope,
              r.amount AS redemption_amount, r.offering_scope AS redemption_scope,
              l.amount AS ledger_amount
       FROM wallet_walletgrant g
       JOIN wallet_discountcoderedemption r ON r.grant_id = g.id
       JOIN wallet_walletledgerentry l ON l.grant_id = g.id
       JOIN access_customer c ON c.id = g.customer_id
       WHERE c.telegram_id = 110502`,
    );
    expect(grant.rows).toEqual([
      {
        id: grant.rows[0].id,
        amount: 80,
        offering_scope: ["thesis"],
        redemption_amount: 80,
        redemption_scope: ["thesis"],
        ledger_amount: 80,
      },
    ]);

    const alreadyRedeemed = await sendUpdate(
      "110503",
      { text: "wallet:redeem" },
      "wallet-redeem-prompt-110503",
    );
    expect(alreadyRedeemed.status).toBe(200);
    const duplicate = await sendUpdate(
      "110503",
      { kind: "message", text: "PROMO110502" },
      "wallet-code-duplicate-110503",
    );
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.redemption).toMatchObject({
      status: "rejected",
      credit: 0,
    });

    const changePath = `/admin/wallet/discountcode/${discountId}/change/`;
    const changePage = await fetchAdminPage(state, changePath, sessionid);
    expect(changePage.status, changePage.html.slice(0, 500)).toBe(200);
    const edited = await postAdminForm(state, changePath, sessionid, changePage, {
      code: "PROMO110502",
      amount: "150",
      scope: "selected",
      offering_scope: String(ids.paper),
      deadline: "",
      version: "1",
      correlation_key: "discount-edit-110502",
      reason: "Promotion revision",
      _save: "Save",
    });
    expect(edited.status, edited.html.slice(0, 500)).toBe(302);
    const updated = await client.query(
      `SELECT id::int AS id, code, amount, version, deadline
       FROM wallet_discountcode WHERE id = $1`,
      [discountId],
    );
    expect(updated.rows).toEqual([
      {
        id: discountId,
        code: "PROMO110502",
        amount: 150,
        version: 2,
        deadline: null,
      },
    ]);
    const updatedScope = await client.query(
      `SELECT o.key
       FROM wallet_discountcode_offering_scope link
       JOIN catalog_offering o ON o.id = link.offering_id
       WHERE link.discountcode_id = $1`,
      [discountId],
    );
    expect(updatedScope.rows.map((row) => row.key)).toEqual(["paper"]);
    const editAction = await client.query(
      `SELECT u.username, a.operation, a.target_id, a.reason
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["discount-edit-110502"],
    );
    expect(editAction.rows).toEqual([
      {
        username: "manager-110502",
        operation: "update_discount_code",
        target_id: String(discountId),
        reason: "Promotion revision",
      },
    ]);
    const preservedGrant = await client.query(
      `SELECT g.id::int AS id, g.amount, g.offering_scope,
              r.amount AS redemption_amount, r.offering_scope AS redemption_scope
       FROM wallet_walletgrant g
       JOIN wallet_discountcoderedemption r ON r.grant_id = g.id
       JOIN access_customer c ON c.id = g.customer_id
       WHERE c.telegram_id = 110502`,
    );
    expect(preservedGrant.rows).toEqual([
      {
        id: grant.rows[0].id,
        amount: 80,
        offering_scope: ["thesis"],
        redemption_amount: 80,
        redemption_scope: ["thesis"],
      },
    ]);
    const secondAttempt = await sendUpdate(
      "110503",
      { text: "wallet:redeem" },
      "wallet-redeem-prompt-again-110503",
    );
    expect(secondAttempt.status).toBe(200);
    expect(
      (
        await sendUpdate(
          "110503",
          { kind: "message", text: "PROMO110502" },
          "wallet-code-after-edit-110503",
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletgrant g JOIN access_customer c ON c.id = g.customer_id WHERE c.telegram_id = 110503",
        )
      ).rows[0].count,
    ).toBe(0);

    const expiredPage = await fetchAdminPage(state, addPath, sessionid);
    const expiredCreated = await postAdminForm(
      state,
      addPath,
      sessionid,
      expiredPage,
      {
        code: "EXPIRED110502",
        amount: "25",
        scope: "shop",
        deadline: "1404/01/10 09:00",
        version: "1",
        correlation_key: "discount-expired-110502",
        reason: "Short promotion",
        _save: "Save",
      },
    );
    expect(expiredCreated.status, expiredCreated.html.slice(0, 500)).toBe(302);
    expiredId = (
      await client.query(
        "SELECT id::int AS id FROM wallet_discountcode WHERE code = $1",
        ["EXPIRED110502"],
      )
    ).rows[0].id as number;
    await control("/__control/clock", "PUT", { now: "2025-03-30T06:00:00Z" });
    expect(
      (
        await sendUpdate(
          "110503",
          { text: "wallet:redeem" },
          "wallet-redeem-prompt-expired-110503",
        )
      ).status,
    ).toBe(200);
    const expired = await sendUpdate(
      "110503",
      { kind: "message", text: "EXPIRED110502" },
      "wallet-code-expired-110503",
    );
    expect(expired.status).toBe(400);
    expect(expired.body.redemption).toMatchObject({
      status: "rejected",
      credit: 0,
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletgrant g JOIN access_customer c ON c.id = g.customer_id WHERE c.telegram_id = 110503",
        )
      ).rows[0].count,
    ).toBe(0);
  } finally {
    await client
      .query(
        `DELETE FROM wallet_walletledgerentry
         WHERE customer_id IN (SELECT id FROM access_customer WHERE telegram_id IN (110502, 110503))`,
      )
      .catch(() => {});
    await client
      .query(
        `DELETE FROM wallet_discountcoderedemption
         WHERE customer_id IN (SELECT id FROM access_customer WHERE telegram_id IN (110502, 110503))`,
      )
      .catch(() => {});
    await client
      .query(
        `DELETE FROM wallet_walletallocation
         WHERE grant_id IN (
           SELECT id FROM wallet_walletgrant
           WHERE customer_id IN (SELECT id FROM access_customer WHERE telegram_id IN (110502, 110503))
         )`,
      )
      .catch(() => {});
    await client
      .query(
        `DELETE FROM wallet_walletgrant
         WHERE customer_id IN (SELECT id FROM access_customer WHERE telegram_id IN (110502, 110503))`,
      )
      .catch(() => {});
    if (discountId !== undefined) {
      await client
        .query("DELETE FROM wallet_discountcode_offering_scope WHERE discountcode_id = $1", [discountId])
        .catch(() => {});
      await client
        .query("DELETE FROM wallet_discountcode WHERE id = $1", [discountId])
        .catch(() => {});
    }
    if (expiredId !== undefined) {
      await client
        .query("DELETE FROM wallet_discountcode_offering_scope WHERE discountcode_id = $1", [expiredId])
        .catch(() => {});
      await client
        .query("DELETE FROM wallet_discountcode WHERE id = $1", [expiredId])
        .catch(() => {});
    }
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)",
        [
          [
            "discount-issue-110502",
            "discount-edit-110502",
            "discount-expired-110502",
          ],
        ],
      )
      .catch(() => {});
    await client
      .query("DELETE FROM access_customer WHERE telegram_id IN (110502, 110503)")
      .catch(() => {});
    await client.end();
    await control("/__control/clock", "PUT", { now: null }).catch(() => {});
    await control("/__control/restart-server", "POST").catch(() => {});
  }
}, 90_000);
