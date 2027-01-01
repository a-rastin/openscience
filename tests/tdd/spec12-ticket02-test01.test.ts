import pg from "pg";
import { expect, test } from "vitest";
import { createManagerAccount } from "../harness/admin";
import { runPreflight } from "../harness/preflight";
import { readHarnessState } from "../harness/state";

test("Preflight rejects a bot without administrator access to the configured public channel and withholds launch readiness", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database });
  await client.connect();
  const username = "preflight-manager-120201";
  const original = await client.query(
    "SELECT terms, support_telegram, support_email FROM access_configuration WHERE id = 1",
  );
  const controlUrl = `${state.telegramApiBaseUrl}/__control`;
  const setMembership = async (status: string) => {
    expect(
      (
        await fetch(controlUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            memberships: { [String(state.telegramBotId)]: { status } },
          }),
        })
      ).status,
    ).toBe(200);
  };
  try {
    await createManagerAccount(username, "unused-password", "JBSWY3DPEHPK3PXP");
    await client.query(
      "UPDATE access_configuration SET terms = $1, support_telegram = $2, support_email = $3 WHERE id = 1",
      ["شرایط استفاده برای پیش‌بررسی", "@harness_support", "support@example.invalid"],
    );

    await setMembership("member");
    const denied = runPreflight(state);
    expect(denied.code).not.toBe(0);
    expect(denied.stdout).toContain("FAIL public_channel_admin");
    expect(denied.stdout.toLowerCase()).toContain("administrator");
    expect(denied.stdout).toContain("Launch readiness: withheld");
    expect(denied.output).not.toContain(state.botApiToken);
    expect(denied.output).not.toContain(state.telegramBotToken);
    expect(denied.output).not.toContain(state.publicChannelId);
    expect(denied.output).not.toContain(state.staffChannelId);
    expect(denied.output).not.toContain("شرایط استفاده برای پیش‌بررسی");

    const control = (await (await fetch(controlUrl)).json()) as {
      documentUploads: Array<{ chatId: string; fileName: string }>;
    };
    expect(
      control.documentUploads.some(
        (upload) => upload.chatId === state.staffChannelId,
      ),
    ).toBe(true);

    await setMembership("administrator");
    const allowed = runPreflight(state);
    expect(allowed.code, allowed.output).toBe(0);
    expect(allowed.stdout).toContain("PASS public_channel_admin");
    expect(allowed.stdout).toContain("Launch readiness: ready");
  } finally {
    await client
      .query(
        "DELETE FROM access_managersecondfactor WHERE user_id = (SELECT id FROM auth_user WHERE username = $1)",
        [username],
      )
      .catch(() => {});
    await client
      .query("DELETE FROM auth_user WHERE username = $1", [username])
      .catch(() => {});
    if (original.rows[0]) {
      await client
        .query(
          "UPDATE access_configuration SET terms = $1, support_telegram = $2, support_email = $3 WHERE id = 1",
          [
            original.rows[0].terms,
            original.rows[0].support_telegram,
            original.rows[0].support_email,
          ],
        )
        .catch(() => {});
    }
    await fetch(controlUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).catch(() => {});
    await client.end();
  }
}, 60_000);
