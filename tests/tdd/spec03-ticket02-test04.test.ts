import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Competing dashboard saves against one version let one advance once and show the other the latest conflict", async () => {
  const state = readHarnessState();
  const usernameA = "manager-930604-a";
  const usernameB = "manager-930604-b";
  const [sessionA, sessionB] = await Promise.all([
    createManagerSession(usernameA),
    createManagerSession(usernameB),
  ]);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  let phdRateId: number | undefined;
  let original: Record<string, number> | undefined;
  try {
    const phdResult = await client.query(
      `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
              r.standard_days, r.rush_days, r.version
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       JOIN catalog_degree d ON d.id = r.degree_id
       WHERE o.key = 'thesis' AND d.key = 'phd'`,
    );
    const phd = phdResult.rows[0];
    phdRateId = phd.id;
    original = {
      base_price: phd.base_price,
      rush_surcharge: phd.rush_surcharge,
      standard_days: phd.standard_days,
      rush_days: phd.rush_days,
      version: phd.version,
    };
    const path = `/admin/catalog/rate/${phdRateId}/change/`;
    const [pageA, pageB] = await Promise.all([
      fetchAdminPage(state, path, sessionA),
      fetchAdminPage(state, path, sessionB),
    ]);
    expect(pageA.status, pageA.html.slice(0, 500)).toBe(200);
    expect(pageB.status, pageB.html.slice(0, 500)).toBe(200);

    const termsA = {
      base_price: "3100",
      rush_surcharge: "900",
      standard_days: "20",
      rush_days: "6",
    };
    const termsB = {
      base_price: "3200",
      rush_surcharge: "950",
      standard_days: "22",
      rush_days: "8",
    };
    const [resultA, resultB] = await Promise.all([
      postAdminForm(state, path, sessionA, pageA, {
        ...termsA,
        version: String(original.version),
        _save: "Save",
      }),
      postAdminForm(state, path, sessionB, pageB, {
        ...termsB,
        version: String(original.version),
        _save: "Save",
      }),
    ]);

    const statuses = [resultA.status, resultB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([302, 409]);
    const conflict = resultA.status === 409 ? resultA : resultB;

    const edited = await client.query(
      `SELECT base_price, rush_surcharge, standard_days, rush_days, version
       FROM catalog_rate WHERE id = $1`,
      [phdRateId],
    );
    const latest = edited.rows[0] as Record<string, number>;
    expect(latest.version).toBe(original.version + 1);
    const wonA =
      latest.base_price === Number(termsA.base_price) &&
      latest.rush_surcharge === Number(termsA.rush_surcharge) &&
      latest.standard_days === Number(termsA.standard_days) &&
      latest.rush_days === Number(termsA.rush_days);
    const wonB =
      latest.base_price === Number(termsB.base_price) &&
      latest.rush_surcharge === Number(termsB.rush_surcharge) &&
      latest.standard_days === Number(termsB.standard_days) &&
      latest.rush_days === Number(termsB.rush_days);
    expect(wonA || wonB).toBe(true);

    expect(conflict.html).toContain("تعارض نسخه");
    expect(conflict.html).toContain(String(latest.version));
    expect(conflict.html).toContain(String(latest.base_price));
    expect(conflict.html).toContain(String(latest.rush_surcharge));
    expect(conflict.html).toContain(String(latest.standard_days));
    expect(conflict.html).toContain(String(latest.rush_days));

    const actions = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE target_type = 'rate' AND target_id = $1`,
      [String(phdRateId)],
    );
    expect(actions.rows[0].count).toBe(1);
  } finally {
    if (phdRateId !== undefined && original) {
      await client.query(
        `UPDATE catalog_rate
         SET base_price = $1, rush_surcharge = $2, standard_days = $3,
             rush_days = $4, version = $5
         WHERE id = $6`,
        [
          original.base_price,
          original.rush_surcharge,
          original.standard_days,
          original.rush_days,
          original.version,
          phdRateId,
        ],
      );
      await client
        .query(
          "DELETE FROM audit_manageraction WHERE target_type = 'rate' AND target_id = $1",
          [String(phdRateId)],
        )
        .catch(() => {});
    }
    await client.end();
  }
}, 30_000);
