import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { reportCustomer, walletCreditRange } from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Outstanding credit includes opening balance and linked Discount Code, Referral Reward and Manager adjustment grants", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111205");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111205;
  const openingAt = "2025-10-23T12:00:00Z";
  const rangeAt = "2025-10-24T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const discountGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'discount:credit-sources-111205', 80, '["thesis"]', $2)
         RETURNING id`,
        [customer, openingAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 80, $3)`,
      [customer, discountGrant, openingAt],
    );
    const discountAllocation = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at)
         VALUES ($1, 'credit-discount-spend-111205', 30, 'spent', $2)
         RETURNING id`,
        [discountGrant, openingAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, $3, -30, $4), ($1, $2, $3, 30, $5)`,
      [customer, discountGrant, discountAllocation, openingAt, rangeAt],
    );

    const referralGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'referral-reward:credit-sources-order-111205', 100, '[]', $2)
         RETURNING id`,
        [customer, openingAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 100, $3)`,
      [customer, referralGrant, openingAt],
    );
    const referralAllocation = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at)
         VALUES ($1, 'credit-referral-spend-111205', 60, 'spent', $2)
         RETURNING id`,
        [referralGrant, openingAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, $3, -60, $4)`,
      [customer, referralGrant, referralAllocation, openingAt],
    );
    await client.query(
      `INSERT INTO wallet_walletallocation
         (grant_id, attempt_reference, amount, status, created_at)
       VALUES ($1, 'credit-referral-reserved-111205', 25, 'allocated', $2)`,
      [referralGrant, rangeAt],
    );

    const managerGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'manager-adjustment:credit-sources-111205', 40, '[]', $2)
         RETURNING id`,
        [customer, rangeAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 40, $3)`,
      [customer, managerGrant, rangeAt],
    );

    const page = await fetchAdminPage(
      state,
      walletCreditRange("1404/08/02"),
      session,
    );
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toMatch(/<dd id="opening-credit">90<\/dd>/);
    expect(page.html).toMatch(/<dd id="period-credit">70<\/dd>/);
    expect(page.html).toMatch(/<dd id="outstanding-credit">160<\/dd>/);

    const grants = [
      { id: discountGrant, source: "discount_code", scope: "thesis", outstanding: 80 },
      { id: referralGrant, source: "referral_reward", scope: "shop-wide", outstanding: 40 },
      { id: managerGrant, source: "manager_adjustment", scope: "shop-wide", outstanding: 40 },
    ];
    for (const grant of grants) {
      expect(page.html).toMatch(
        new RegExp(
          `<section id="grant-${grant.id}"[^>]*data-source="${grant.source}"[^>]*data-offering-scope="${grant.scope}"[^>]*data-outstanding="${grant.outstanding}"`,
        ),
      );
      expect(page.html).toContain(
        `/admin/wallet/walletgrant/${grant.id}/change/`,
      );
      expect(page.html).toMatch(
        new RegExp(
          `<span id="grant-${grant.id}-outstanding">${grant.outstanding}</span>`,
        ),
      );
    }
    expect(page.html).toContain("Discount Code");
    expect(page.html).toContain("Referral Reward");
    expect(page.html).toContain("Manager adjustment");

    const entries = [
      ...page.html.matchAll(
        /<li data-entry="(\d+)" data-grant="(\d+)" data-kind="([^"]+)" data-period="([^"]+)" data-amount="(-?\d+)">\s*<a href="([^"]+)"/g,
      ),
    ].map((match) => ({
      id: match[1],
      grant: match[2],
      kind: match[3],
      period: match[4],
      amount: Number(match[5]),
      href: match[6],
    }));
    expect(entries).toHaveLength(6);
    expect(entries.filter((entry) => entry.period === "opening").map((entry) => entry.amount))
      .toEqual([80, -30, 100, -60]);
    expect(entries.filter((entry) => entry.period === "range").map((entry) => entry.amount))
      .toEqual([30, 40]);
    expect(entries.reduce((total, entry) => total + entry.amount, 0)).toBe(160);
    const credits = await client.query<{ id: string }>(
      "SELECT id FROM wallet_walletledgerentry WHERE customer_id = $1",
      [customer],
    );
    for (const entry of entries) {
      expect(credits.rows.map((row) => row.id)).toContain(entry.id);
      expect(entry.href).toContain(
        `/admin/wallet/walletledgerentry/${entry.id}/change/`,
      );
    }
  } finally {
    await client.end();
  }
}, 30_000);
