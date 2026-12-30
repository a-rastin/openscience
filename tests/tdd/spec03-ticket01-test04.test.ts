import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = join(root, ".venv/bin/python");

test("Rerunning deployment seeding preserves a PhD thesis price edit and leaves fourteen rates", async () => {
  const state = readHarnessState();
  const senderId = "930401";
  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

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

  const seed = () =>
    spawnSync(python, ["manage.py", "seed_catalog"], {
      cwd: root,
      env,
      encoding: "utf8",
    });

  const rateRow = async (offering: string, degree: string) => {
    const result = await client.query(
      `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
              r.standard_days, r.rush_days, r.version
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       JOIN catalog_degree d ON d.id = r.degree_id
       WHERE o.key = $1 AND d.key = $2`,
      [offering, degree],
    );
    return result.rows[0];
  };

  let phdRateId: number | undefined;
  try {
    const phd = await rateRow("thesis", "phd");
    const professional = await rateRow("thesis", "professional_doctorate");
    phdRateId = phd.id;
    expect(phd.base_price).toBe(2800);
    expect(professional.base_price).toBe(2800);

    await client.query(
      "UPDATE catalog_rate SET base_price = $1, version = $2 WHERE id = $3",
      [2900, 7, phdRateId],
    );

    const firstSeed = seed();
    expect(firstSeed.status, firstSeed.stderr).toBe(0);
    const secondSeed = seed();
    expect(secondSeed.status, secondSeed.stderr).toBe(0);

    const edited = await rateRow("thesis", "phd");
    expect(edited.id).toBe(phdRateId);
    expect(edited.base_price).toBe(2900);
    expect(edited.version).toBe(7);
    expect(edited.rush_surcharge).toBe(800);
    expect(edited.standard_days).toBe(21);
    expect(edited.rush_days).toBe(7);

    const professionalAfter = await rateRow(
      "thesis",
      "professional_doctorate",
    );
    expect(professionalAfter.base_price).toBe(2800);
    expect(professionalAfter.version).toBe(1);

    const count = await client.query(
      "SELECT count(*)::int AS count FROM catalog_rate",
    );
    expect(count.rows[0].count).toBe(14);

    const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
    });
    expect(control.status).toBe(200);
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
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
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.view).toBe("prices");
    expect(body.message).toContain(
      "PhD: عادی 2,900 استار در 21 روز؛ فوری 3,700 استار در 7 روز",
    );
  } finally {
    if (phdRateId !== undefined) {
      await client.query(
        "UPDATE catalog_rate SET base_price = 2800, version = 1 WHERE id = $1",
        [phdRateId],
      );
    }
    await client.end();
  }
});
