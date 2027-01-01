import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A Manager updates terms and support contacts shown by the Persian bot and changes Synthetic Data terms without rewriting prior consent", async () => {
  const state = readHarnessState();
  const control = async (body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const sendUpdate = async (senderId: string, text: string) => {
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
        text,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const sessionid = await createManagerSession("manager-110503");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let consentId: number | undefined;
  let orderId: number | undefined;
  let customerId: number | undefined;
  let original:
    | {
        terms: string;
        support_telegram: string;
        support_email: string;
        synthetic_data_terms: string;
        synthetic_data_terms_version: number;
        version: number;
      }
    | undefined;
  try {
    await control({
      memberships: {
        "110503": { status: "member" },
      },
    });
    const configPath = "/admin/access/configuration/1/change/";
    const page = await fetchAdminPage(state, configPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    for (const field of [
      "terms",
      "support_telegram",
      "support_email",
      "synthetic_data_terms",
      "version",
      "correlation_key",
      "reason",
    ]) {
      expect(page.html).toContain(`name="${field}"`);
    }

    const saved = (
      await client.query(
        `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                synthetic_data_terms_version, version
         FROM access_configuration WHERE id = 1`,
      )
    ).rows[0];
    original = saved as typeof original;

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering,
          intake_completed, version)
       SELECT c.id, 'consent-order-110503', 'Consent order 110503',
              'Researcher', 'intake', 'thesis', TRUE, 1
       FROM access_customer c
       WHERE c.telegram_id = 110503
       RETURNING id::int AS id`,
    );
    if (order.rows.length === 0) {
      const createdCustomer = await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110503, 'مشتری 110503') RETURNING id::int AS id`,
      );
      customerId = createdCustomer.rows[0].id as number;
      orderId = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, state, offering,
              intake_completed, version)
           VALUES ($1, 'consent-order-110503', 'Consent order 110503',
                   'Researcher', 'intake', 'thesis', TRUE, 1)
           RETURNING id::int AS id`,
          [customerId],
        )
      ).rows[0].id as number;
    } else {
      orderId = order.rows[0].id as number;
      customerId = (
        await client.query(
          "SELECT id::int AS id FROM access_customer WHERE telegram_id = 110503",
        )
      ).rows[0].id as number;
    }
    const priorWording = "شرایط سنتتیک پیشین 110503";
    const priorConsent = {
      wording: priorWording,
      wording_version: 41,
      accepted_at: "2027-01-01T10:00:00Z",
    };
    consentId = (
      await client.query(
        `INSERT INTO orders_syntheticdataconsent
           (order_id, customer_id, wording, wording_version, accepted_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id::int AS id`,
        [
          orderId,
          customerId,
          priorConsent.wording,
          priorConsent.wording_version,
          priorConsent.accepted_at,
        ],
      )
    ).rows[0].id as number;

    const newTerms = "شرایط استفادهٔ تازه 110503 برای مشتریان.";
    const newTelegram = "@support_110503";
    const newEmail = "support110503@example.test";
    const firstEdit = await postAdminForm(state, configPath, sessionid, page, {
      terms: newTerms,
      support_telegram: newTelegram,
      support_email: newEmail,
      synthetic_data_terms: original.synthetic_data_terms,
      version: String(original.version),
      correlation_key: "config-contact-110503",
      reason: "Support contacts refresh",
      _save: "Save",
    });
    expect(firstEdit.status, firstEdit.html.slice(0, 500)).toBe(302);
    const afterFirst = (
      await client.query(
        `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                synthetic_data_terms_version, version
         FROM access_configuration WHERE id = 1`,
      )
    ).rows[0];
    expect(afterFirst).toEqual({
      terms: newTerms,
      support_telegram: newTelegram,
      support_email: newEmail,
      synthetic_data_terms: original.synthetic_data_terms,
      synthetic_data_terms_version: original.synthetic_data_terms_version,
      version: original.version + 1,
    });
    const contactAction = (
      await client.query(
        `SELECT u.username, a.operation, a.target_type, a.target_id, a.reason,
                a.before, a.after
         FROM audit_manageraction a
         JOIN auth_user u ON u.id = a.manager_id
         WHERE a.correlation_key = $1`,
        ["config-contact-110503"],
      )
    ).rows[0];
    expect(contactAction).toMatchObject({
      username: "manager-110503",
      operation: "update_configuration",
      target_type: "configuration",
      target_id: "1",
      reason: "Support contacts refresh",
    });
    expect(JSON.stringify(contactAction.after)).not.toContain(newEmail);
    expect(JSON.stringify(contactAction.after)).not.toContain(newTelegram);

    await sendUpdate("110503", "/start");
    const termsView = await sendUpdate("110503", "/terms");
    expect(termsView.status).toBe(200);
    expect(termsView.body).toMatchObject({
      view: "terms",
      message: expect.stringContaining(newTerms),
    });
    const supportView = await sendUpdate("110503", "/support");
    expect(supportView.status).toBe(200);
    expect(supportView.body).toMatchObject({
      view: "support",
      message: expect.stringContaining(newTelegram),
    });
    expect(supportView.body.message).toContain(newEmail);

    const freshPage = await fetchAdminPage(state, configPath, sessionid);
    const newSyntheticTerms = "شرایط سنتتیک تازه 110503 برای رضایت آگاهانه.";
    const secondEdit = await postAdminForm(
      state,
      configPath,
      sessionid,
      freshPage,
      {
        terms: newTerms,
        support_telegram: newTelegram,
        support_email: newEmail,
        synthetic_data_terms: newSyntheticTerms,
        version: String(original.version + 1),
        correlation_key: "config-synthetic-110503",
        reason: "Consent terms update",
        _save: "Save",
      },
    );
    expect(secondEdit.status, secondEdit.html.slice(0, 500)).toBe(302);
    const afterSecond = (
      await client.query(
        `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                synthetic_data_terms_version, version
         FROM access_configuration WHERE id = 1`,
      )
    ).rows[0];
    expect(afterSecond).toEqual({
      terms: newTerms,
      support_telegram: newTelegram,
      support_email: newEmail,
      synthetic_data_terms: newSyntheticTerms,
      synthetic_data_terms_version:
        original.synthetic_data_terms_version + 1,
      version: original.version + 2,
    });
    const consentAfter = await client.query(
      `SELECT wording, wording_version, accepted_at
       FROM orders_syntheticdataconsent WHERE id = $1`,
      [consentId],
    );
    expect(consentAfter.rows).toEqual([priorConsent]);
    const consentPage = await fetchAdminPage(
      state,
      `/admin/orders/syntheticdataconsent/${consentId}/change/`,
      sessionid,
    );
    expect(consentPage.status, consentPage.html.slice(0, 500)).toBe(200);
    expect(consentPage.html).toContain(priorWording);
    expect(consentPage.html).not.toContain(newSyntheticTerms);
  } finally {
    if (consentId !== undefined) {
      await client
        .query("DELETE FROM orders_syntheticdataconsent WHERE id = $1", [
          consentId,
        ])
        .catch(() => {});
    }
    if (orderId !== undefined) {
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)",
        [["config-contact-110503", "config-synthetic-110503"]],
      )
      .catch(() => {});
    if (original) {
      await client
        .query(
          `UPDATE access_configuration
           SET terms = $1, support_telegram = $2, support_email = $3,
               synthetic_data_terms = $4, synthetic_data_terms_version = $5,
               version = $6
           WHERE id = 1`,
          [
            original.terms,
            original.support_telegram,
            original.support_email,
            original.synthetic_data_terms,
            original.synthetic_data_terms_version,
            original.version,
          ],
        )
        .catch(() => {});
    }
    await client.end();
  }
}, 60_000);
