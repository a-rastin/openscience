import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = join(root, ".venv/bin/python");

test("A Manager edits PhD thesis terms in the dashboard and the Persian prices view shows them after redeployment", async () => {
  const state = readHarnessState();
  const senderId = "930601";
  const username = `manager-${senderId}`;
  const sessionid = await createManagerSession(username);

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
    const page = await fetchAdminPage(state, path, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toContain('name="base_price"');
    expect(page.html).toContain('name="rush_surcharge"');
    expect(page.html).toContain('name="standard_days"');
    expect(page.html).toContain('name="rush_days"');

    const unauthenticatedPage = await fetchAdminPage(state, path);
    if (unauthenticatedPage.status === 200 && unauthenticatedPage.csrfToken) {
      const rejected = await postAdminForm(
        state,
        path,
        undefined,
        unauthenticatedPage,
        {
          base_price: "9999",
          rush_surcharge: "100",
          standard_days: "20",
          rush_days: "6",
          version: String(original.version),
          _save: "Save",
        },
      );
      expect([302, 403]).toContain(rejected.status);
    }

    const response = await postAdminForm(state, path, sessionid, page, {
      base_price: "3100",
      rush_surcharge: "900",
      standard_days: "20",
      rush_days: "6",
      version: String(original.version),
      _save: "Save",
    });
    expect(response.status, response.html.slice(0, 500)).toBe(302);

    const edited = await client.query(
      `SELECT base_price, rush_surcharge, standard_days, rush_days, version
       FROM catalog_rate WHERE id = $1`,
      [phdRateId],
    );
    expect(edited.rows[0]).toMatchObject({
      base_price: 3100,
      rush_surcharge: 900,
      standard_days: 20,
      rush_days: 6,
      version: original.version + 1,
    });

    const env = {
      ...process.env,
      DEBUG: "False",
      ALLOWED_HOSTS: "127.0.0.1",
      SECRET_KEY: state.secretKey,
      BOT_API_TOKEN: state.botApiToken,
      TELEGRAM_BOT_TOKEN: state.telegramBotToken,
      TELEGRAM_BOT_USERNAME: state.telegramBotUsername,
      TELEGRAM_API_BASE_URL: state.telegramApiBaseUrl,
      PUBLIC_CHANNEL_ID: state.publicChannelId,
      PUBLIC_CHANNEL_JOIN_URL: state.publicChannelJoinUrl,
      DB_NAME: state.database.name,
      DB_USER: state.database.user,
      DB_PASSWORD: state.database.password,
      DB_HOST: state.database.host,
      DB_PORT: String(state.database.port),
      OPENSCIENCE_CLOCK_FILE: state.clockFile,
      PYTHONUNBUFFERED: "1",
    };
    const seed = spawnSync(python, ["manage.py", "seed_catalog"], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    expect(seed.status, seed.stderr).toBe(0);
    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);

    const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberships: { [senderId]: { status: "member" } },
      }),
    });
    expect(control.status).toBe(200);
    const prices = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        kind: "message",
        text: "/price",
      }),
    });
    expect(prices.status).toBe(200);
    const body = await prices.json();
    expect(body.view).toBe("prices");
    expect(body.message).toContain(
      "PhD: عادی 3,100 استار در 20 روز؛ فوری 4,000 استار در 6 روز",
    );
    expect(body.message).toContain(
      "دکتری حرفه‌ای: عادی 2,800 استار در 21 روز؛ فوری 3,600 استار در 7 روز",
    );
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
