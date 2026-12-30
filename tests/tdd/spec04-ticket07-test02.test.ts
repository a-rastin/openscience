import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Owning Customer consent records displayed wording version identities and UTC time once while stale foreign and non-affirmative responses fail", async () => {
  const state = readHarnessState();
  const senderId = "940672";
  const foreignSenderId = "940673";
  const firstTerms =
    "شرایط سنتتیک نخست: داده‌های شبیه‌سازی‌شده برای مطالعه تولید می‌شوند.";
  const currentTerms =
    "شرایط سنتتیک دوم: داده‌ها شبیه‌سازی و پیش از تحویل برچسب‌گذاری می‌شوند.";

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
    identity: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": identity,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${identity}`,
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
    identity: string,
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
    return sendUpdate(identity, body, retryKey);
  };

  try {
    await client.query(
      `UPDATE access_configuration
       SET synthetic_data_terms = $1, synthetic_data_terms_version = 3
       WHERE id = 1`,
      [firstTerms],
    );
    await control("/__control", "PUT", {
      memberships: {
        [senderId]: { status: "member" },
        [foreignSenderId]: { status: "member" },
      },
    });
    for (const identity of [senderId, foreignSenderId]) {
      await sendUpdate(identity, { kind: "message", text: "/start" }, `start-${identity}`);
    }
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:thesis" },
      "start-thesis-940672",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const order = await client.query(
      "SELECT id::int AS id FROM orders_order WHERE reference = $1",
      [reference],
    );
    const proposalReference = "private-proposal-940672";
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, 'proposal', true, '/private/secret-940672')`,
      [order.rows[0].id, proposalReference],
    );
    for (const [step, version, value, retryKey] of [
      ["university", 1, "دانشگاه اصفهان", "answer-university-940672"],
      ["degree", 2, "phd", "answer-degree-940672"],
      ["major", 3, "فیزیک", "answer-major-940672"],
    ] as const) {
      expect(
        (
          await answer(
            senderId,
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
          senderId,
          reference,
          "proposal",
          4,
          null,
          "answer-proposal-940672",
          proposalReference,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await answer(
          senderId,
          reference,
          "findings",
          5,
          "no",
          "answer-findings-940672",
        )
      ).status,
    ).toBe(200);
    const dataNo = await answer(
      senderId,
      reference,
      "data",
      6,
      "no",
      "answer-data-940672",
    );
    expect(dataNo.status).toBe(200);
    expect(dataNo.body.message).toContain(firstTerms);
    const firstConsentButton = (dataNo.body.buttons as Array<{
      text: string;
      action: string;
    }>).find((button) => button.text === "بله");
    expect(firstConsentButton?.action).toMatch(/:yes:3$/);

    const foreignAttempt = await sendUpdate(
      foreignSenderId,
      { text: firstConsentButton!.action },
      "foreign-consent-940673",
    );
    expect(foreignAttempt.status).toBe(404);
    expect(foreignAttempt.body).toMatchObject({ reason: "draft_not_found" });

    const staleDraft = await sendUpdate(
      senderId,
      { text: `intake:answer:${reference}:consent:6:yes:3` },
      "stale-consent-940672",
    );
    expect(staleDraft.status).toBe(409);
    expect(staleDraft.body).toMatchObject({
      reason: "intake_version_conflict",
      draft: { step: "consent", version: 7 },
    });

    const wrongStep = await sendUpdate(
      senderId,
      { text: `intake:answer:${reference}:data:7:yes:3` },
      "wrong-step-consent-940672",
    );
    expect(wrongStep.status).toBe(409);
    expect(wrongStep.body).toMatchObject({ reason: "intake_step_mismatch" });

    await client.query(
      `UPDATE access_configuration
       SET synthetic_data_terms = $1, synthetic_data_terms_version = 4
       WHERE id = 1`,
      [currentTerms],
    );
    const staleTerms = await sendUpdate(
      senderId,
      { text: firstConsentButton!.action },
      "stale-terms-consent-940672",
    );
    expect(staleTerms.status).toBe(400);
    expect(staleTerms.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "consent", version: 7 },
      question: { step: "consent", terms_version: 4 },
    });
    expect(staleTerms.body.message).toContain(currentTerms);
    const currentConsentButton = (staleTerms.body.buttons as Array<{
      text: string;
      action: string;
    }>).find((button) => button.text === "بله");
    expect(currentConsentButton?.action).toMatch(/:yes:4$/);

    const beforeRegistration = await client.query(
      `SELECT count(*)::int AS count
       FROM orders_syntheticdataconsent c
       JOIN orders_order o ON o.id = c.order_id
       WHERE o.reference = $1`,
      [reference],
    );
    expect(beforeRegistration.rows).toEqual([{ count: 0 }]);

    const nonAffirmative = await sendUpdate(
      senderId,
      {
        text: `intake:answer:${reference}:consent:7`,
        answer: "no",
      },
      "non-affirmative-consent-940672",
    );
    expect(nonAffirmative.status).toBe(400);
    expect(nonAffirmative.body).toMatchObject({ reason: "invalid_answer" });

    const acceptedBefore = new Date();
    const acceptBody = { text: currentConsentButton!.action };
    const accepted = await sendUpdate(
      senderId,
      acceptBody,
      "accept-consent-940672",
    );
    const acceptedAfter = new Date();
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "thesis",
        step: "completed",
        version: 8,
      },
    });
    expect(accepted.body.message).not.toContain("کد تخفیف");

    const stored = await client.query(
      `SELECT c.wording, c.wording_version,
              c.customer_id::int AS customer_id,
              c.order_id::int AS order_id,
              c.accepted_at, cu.telegram_id, o.reference,
              o.customer_id::int AS order_customer_id,
              d.status, d.current_step, d.version AS draft_version,
              o.intake_completed
       FROM orders_syntheticdataconsent c
       JOIN access_customer cu ON cu.id = c.customer_id
       JOIN orders_order o ON o.id = c.order_id
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE o.reference = $1`,
      [reference],
    );
    expect(stored.rows).toHaveLength(1);
    const consent = stored.rows[0];
    expect(consent.wording).toBe(currentTerms);
    expect(consent.wording_version).toBe(4);
    expect(consent.order_id).toBe(order.rows[0].id);
    expect(consent.customer_id).toBe(consent.order_customer_id);
    expect(Number(consent.telegram_id)).toBe(Number(senderId));
    expect(consent.reference).toBe(reference);
    expect(consent.status).toBe("completed");
    expect(consent.current_step).toBe("completed");
    expect(consent.draft_version).toBe(8);
    expect(consent.intake_completed).toBe(true);
    expect(consent.accepted_at).toBeInstanceOf(Date);
    expect(consent.accepted_at.getTime()).toBeGreaterThanOrEqual(
      acceptedBefore.getTime() - 1000,
    );
    expect(consent.accepted_at.getTime()).toBeLessThanOrEqual(
      acceptedAfter.getTime() + 1000,
    );

    const replay = await sendUpdate(
      senderId,
      acceptBody,
      "accept-consent-940672",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(accepted.body);
    const replayDifferentKey = await sendUpdate(
      senderId,
      acceptBody,
      "accept-consent-replay-940672",
    );
    expect(replayDifferentKey.status).toBe(404);
    expect(replayDifferentKey.body).toMatchObject({
      reason: "draft_not_found",
    });
    const evidence = await client.query(
      `SELECT count(*)::int AS count,
              max(c.accepted_at) AS accepted_at
       FROM orders_syntheticdataconsent c
       JOIN orders_order o ON o.id = c.order_id
       WHERE o.reference = $1`,
      [reference],
    );
    expect(evidence.rows[0].count).toBe(1);
    expect(evidence.rows[0].accepted_at.getTime()).toBe(
      consent.accepted_at.getTime(),
    );
  } finally {
    await client.end();
  }
});
