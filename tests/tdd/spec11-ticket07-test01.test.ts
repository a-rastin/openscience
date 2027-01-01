import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Forged attempts to disable readiness or remove its required Customer recipient are rejected", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110701");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    const policyPath = "/admin/outbox/notificationpolicy/1/change/";
    const page = await fetchAdminPage(state, policyPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    for (const field of [
      "message",
      "recipients",
      "scheduled_at",
      "optional_notifications_enabled",
      "readiness_enabled",
      "readiness_recipient",
      "version",
      "correlation_key",
      "reason",
    ]) {
      expect(page.html).toContain(`name="${field}"`);
    }
    const original = (
      await client.query(
        `SELECT message, scheduled_at, readiness_enabled, readiness_recipient,
                version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0];
    const basePayload = {
      message: "پیام آزمایشی 110701",
      scheduled_at: "1404/01/10 09:00",
      optional_notifications_enabled: "on",
      readiness_enabled: "on",
      readiness_recipient: "customer",
      version: String(original.version),
      reason: "Forged readiness change",
    };
    const forgedPayloads = [
      {
        ...basePayload,
        readiness_enabled: "",
        correlation_key: "forged-readiness-off-110701",
      },
      {
        ...basePayload,
        readiness_enabled: "",
        readiness_recipient: "",
        correlation_key: "forged-readiness-removed-110701",
      },
      {
        ...basePayload,
        readiness_recipient: "",
        correlation_key: "forged-recipient-empty-110701",
      },
      {
        ...basePayload,
        readiness_recipient: "manager",
        correlation_key: "forged-recipient-manager-110701",
      },
    ];
    for (const payload of forgedPayloads) {
      const rejected = await postAdminForm(
        state,
        policyPath,
        sessionid,
        page,
        payload,
      );
      expect(rejected.status, rejected.html.slice(0, 500)).toBe(400);
      const unchanged = (
        await client.query(
          `SELECT message, scheduled_at, readiness_enabled,
                  readiness_recipient, version
           FROM outbox_notificationpolicy WHERE id = 1`,
        )
      ).rows[0];
      expect(unchanged).toEqual(original);
      expect(
        (
          await client.query(
            "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
            [payload.correlation_key],
          )
        ).rows[0].count,
      ).toBe(0);
    }
  } finally {
    await client.end();
  }
}, 30_000);
