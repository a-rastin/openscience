import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command, succeeded } from "../harness/backup";
import { restoreFixture } from "../harness/restore";

test("Restored configuration stays inert and business records remain isolated and read-only", () => {
  const fixture = restoreFixture();
  try {
    fixture.seed(`
from access.models import Customer
from django.contrib.auth import get_user_model
from outbox.models import OutboxWork

get_user_model().objects.create_superuser("${fixture.manager}", password="fixture")
Customer.objects.create(telegram_id=920120702, display_name="Restore read-only fixture")
OutboxWork.objects.create(work_type="notification", effect_key="restore-unstarted-notice", target_version=1)
`);
    fixture.capture({});

    succeeded(fixture.restore());

    const config = readFileSync(join(fixture.workspace, "config", "deployment.env"), "utf8");
    expect(config).toContain("DB_HOST=live-db.invalid");
    const { database } = fixture.isolation();
    const [isolated] = JSON.parse(String(succeeded(command("kiri", ["inspect", database]))));
    expect(isolated.HostConfig.NetworkMode).toBe("none");
    expect(isolated.HostConfig.PortBindings ?? {}).toEqual({});
    expect(fixture.query("SHOW listen_addresses")).toBe("");
    expect(fixture.query("SELECT status FROM outbox_outboxwork WHERE effect_key = 'restore-unstarted-notice'")).toBe("pending");
    expect(fixture.query("SELECT display_name FROM access_customer WHERE telegram_id = 920120702"))
      .toBe("Restore read-only fixture");
    const write = (sql: string) => command("kiri", ["exec", database, "psql", "-X", "-v",
      "ON_ERROR_STOP=1", "-U", "restore", "-d", "restore", "-c", sql]);
    for (const sql of [
      "UPDATE access_customer SET display_name = 'updated' WHERE telegram_id = 920120702",
      "UPDATE auth_user SET is_staff = false WHERE username = 'restore-drill-manager'",
      "UPDATE outbox_outboxwork SET status = 'completed' WHERE effect_key = 'restore-unstarted-notice'",
    ]) {
      const result = write(sql);
      expect(result.status).toBe(1);
      expect(String(result.stderr)).toContain("read-only transaction");
    }
    const rerun = fixture.restore();
    expect(rerun.status).toBe(1);
    expect(fixture.query("SHOW transaction_read_only")).toBe("on");
  } finally {
    fixture.cleanup();
  }
}, 120_000);
