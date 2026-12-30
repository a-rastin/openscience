import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Configured terms and support contacts update Persian views and start menu", async () => {
  const state = readHarnessState();
  const senderId = "707002";
  const displayName = "مشتری 707002";
  const persian = /[\u0600-\u06FF]/;

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendMessage = async (text: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "message",
        display_name: displayName,
        text,
        chat_type: "private",
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const configure = async (
    terms: string,
    supportTelegram: string,
    supportEmail: string,
  ) => {
    await client.query(
      `INSERT INTO access_configuration
         (id, terms, support_telegram, support_email,
          synthetic_data_terms, synthetic_data_terms_version)
       VALUES (1, $1, $2, $3, 'synthetic data terms', 1)
       ON CONFLICT (id) DO UPDATE SET
         terms = EXCLUDED.terms,
         support_telegram = EXCLUDED.support_telegram,
         support_email = EXCLUDED.support_email`,
      [terms, supportTelegram, supportEmail],
    );
  };

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });

    const firstTerms = "شرایط استفادهٔ نسخهٔ نخست: پرداخت کامل پیش از تحویل.";
    const firstTelegram = "@s01_t04_first_support";
    const firstEmail = "s01-t04-first@example.test";
    await configure(firstTerms, firstTelegram, firstEmail);

    const started = await sendMessage("/start");
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      view: "menu",
      message: expect.stringMatching(persian),
      buttons: expect.any(Array),
    });
    const menuButtons = started.body.buttons as Array<{ text: string; action: string }>;
    expect(menuButtons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringMatching(persian),
          action: "view:terms",
        }),
        expect.objectContaining({
          text: expect.stringMatching(persian),
          action: "view:support",
        }),
      ]),
    );

    const termsView = await sendMessage("/terms");
    expect(termsView.status).toBe(200);
    expect(termsView.body).toMatchObject({
      view: "terms",
      message: expect.stringContaining(firstTerms),
    });
    expect(termsView.body.message).toMatch(persian);

    const supportView = await sendMessage("/support");
    expect(supportView.status).toBe(200);
    expect(supportView.body).toMatchObject({
      view: "support",
      message: expect.stringContaining(firstTelegram),
    });
    expect(supportView.body.message).toContain(firstEmail);
    expect(supportView.body.message).toMatch(persian);

    const secondTerms = "شرایط استفادهٔ تازه: اصلاحیهٔ رایگان یک بار.";
    const secondTelegram = "@s01_t04_second_support";
    const secondEmail = "s01-t04-second@example.test";
    await configure(secondTerms, secondTelegram, secondEmail);

    const updatedTermsView = await sendMessage("/terms");
    expect(updatedTermsView.status).toBe(200);
    expect(updatedTermsView.body).toMatchObject({
      view: "terms",
      message: expect.stringContaining(secondTerms),
    });
    expect(updatedTermsView.body.message).not.toContain(firstTerms);

    const updatedSupportView = await sendMessage("/support");
    expect(updatedSupportView.status).toBe(200);
    expect(updatedSupportView.body).toMatchObject({
      view: "support",
      message: expect.stringContaining(secondTelegram),
    });
    expect(updatedSupportView.body.message).toContain(secondEmail);
    expect(updatedSupportView.body.message).not.toContain(firstTelegram);
    expect(updatedSupportView.body.message).not.toContain(firstEmail);
  } finally {
    await client.end();
  }
});
