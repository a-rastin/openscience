import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A Manager changes current Synthetic Data terms while the accepted Order consent stays read-only and unchanged", async () => {
  const state = readHarnessState();
  const senderId = "940674";
  const originalTerms =
    "شرایط سنتتیک اصلی: داده‌های شبیه‌سازی‌شده با برچسب‌گذاری دستی مدیر.";
  const updatedTerms =
    "شرایط سنتتیک تازه: شبیه‌سازی داده‌ها با شرایط جدید و بازبینی تازه.";

  const control = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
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
        display_name: "مشتری 940674",
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  const answer = async (
    reference: string,
    step: string,
    version: number,
    value: string | null,
    retryKey: string,
    fileReference?: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}${
        value === null ? "" : `:${value}`
      }`,
    };
    if (value !== null) body.answer = value;
    if (fileReference !== undefined) body.file_reference = fileReference;
    return sendUpdate(body, retryKey);
  };

  try {
    await client.query(
      `UPDATE access_configuration
       SET synthetic_data_terms = $1, synthetic_data_terms_version = 2
       WHERE id = 1`,
      [originalTerms],
    );
    await control("/__control", "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      "start-940674",
    );
    const started = await sendUpdate(
      { text: "intake:start:thesis" },
      "start-thesis-940674",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const order = await client.query(
      "SELECT id::int AS id FROM orders_order WHERE reference = $1",
      [reference],
    );
    const proposalReference = "private-proposal-940674";
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, 'proposal', true, '/private/secret-940674')`,
      [order.rows[0].id, proposalReference],
    );
    for (const [step, version, value, retryKey] of [
      ["university", 1, "دانشگاه مشهد", "answer-university-940674"],
      ["degree", 2, "masters", "answer-degree-940674"],
      ["major", 3, "آمار", "answer-major-940674"],
    ] as const) {
      expect(
        (
          await answer(
            reference,
            step,
            version,
            value,
            retryKey,
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await answer(
          reference,
          "proposal",
          4,
          null,
          "answer-proposal-940674",
          proposalReference,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          reference,
          "findings",
          5,
          "no",
          "answer-findings-940674",
        )
      ).status,
    ).toBe(200);
    const dataNo = await answer(
      reference,
      "data",
      6,
      "no",
      "answer-data-940674",
    );
    expect(dataNo.status).toBe(200);
    expect(dataNo.body.message).toContain(originalTerms);
    const yesButton = (dataNo.body.buttons as Array<{
      text: string;
      action: string;
    }>).find((button) => button.text === "بله");
    expect(yesButton?.action).toMatch(/:yes:2$/);

    const accepted = await sendUpdate(
      { text: yesButton!.action },
      "accept-consent-940674",
    );
    expect(accepted.status).toBe(200);
    const originalConsent = await client.query(
      `SELECT id::int AS id, wording, wording_version,
              customer_id::int AS customer_id, order_id::int AS order_id,
              accepted_at
       FROM orders_syntheticdataconsent
       WHERE order_id = $1`,
      [order.rows[0].id],
    );
    expect(originalConsent.rows).toHaveLength(1);
    const consent = originalConsent.rows[0];

    const sessionid = await createManagerSession("manager-940674");
    const configurationUrl = "/admin/access/configuration/1/change/";
    const configurationPage = await fetchAdminPage(
      state,
      configurationUrl,
      sessionid,
    );
    expect(configurationPage.status).toBe(200);
    expect(configurationPage.html).toContain(originalTerms);
    const updated = await postAdminForm(
      state,
      configurationUrl,
      sessionid,
      configurationPage,
      { synthetic_data_terms: updatedTerms, _save: "Save" },
    );
    expect(updated.status).toBe(302);

    const configuration = await client.query(
      `SELECT synthetic_data_terms, synthetic_data_terms_version
       FROM access_configuration WHERE id = 1`,
    );
    expect(configuration.rows).toEqual([
      {
        synthetic_data_terms: updatedTerms,
        synthetic_data_terms_version: 3,
      },
    ]);

    const afterChange = await client.query(
      `SELECT id::int AS id, wording, wording_version,
              customer_id::int AS customer_id, order_id::int AS order_id,
              accepted_at
       FROM orders_syntheticdataconsent
       WHERE order_id = $1`,
      [order.rows[0].id],
    );
    expect(afterChange.rows).toEqual([consent]);

    const consentChange = await fetchAdminPage(
      state,
      `/admin/orders/syntheticdataconsent/${consent.id}/change/`,
      sessionid,
    );
    expect(consentChange.status).toBe(200);
    expect(consentChange.html).toContain(originalTerms);
    expect(consentChange.html).not.toContain(updatedTerms);
    expect(consentChange.html).toContain(reference);
    expect(consentChange.html).toContain(senderId);
    expect(consentChange.html).toContain(String(consent.wording_version));
  } finally {
    await client.end();
  }
});
