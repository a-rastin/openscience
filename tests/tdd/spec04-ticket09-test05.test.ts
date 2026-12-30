import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Discarded drafts cannot acquire a Quote and selection survives a slower discard race", async () => {
  const state = readHarnessState();
  const discardedSender = "940907";
  const raceSender = "940908";
  const selectedSender = "940909";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    senderId: string,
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
        display_name: `مشتری ${senderId}`,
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

  let keyCounter = 0;
  const nextKey = (prefix: string) => {
    keyCounter += 1;
    return `${prefix}-940907-${keyCounter}`;
  };

  const addFile = async (
    reference: string,
    fileReference: string,
    purpose: string,
  ) => {
    const order = await client.query(
      "SELECT id::int AS id FROM orders_order WHERE reference = $1",
      [reference],
    );
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path)
       VALUES ($1, $2, $3, true, '/private/secret-race')`,
      [order.rows[0].id, fileReference, purpose],
    );
  };

  const completePaper = async (senderId: string, sourceType: string) => {
    await sendUpdate(
      senderId,
      { kind: "message", text: "/start" },
      nextKey(`start-${senderId}`),
    );
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:paper" },
      nextKey(`start-paper-${senderId}`),
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    expect(
      (
        await sendUpdate(
          senderId,
          {
            text: `intake:answer:${reference}:source_type:1:${sourceType}`,
          },
          nextKey(`source-type-${senderId}`),
        )
      ).status,
    ).toBe(200);
    const sourceFile = `race-source-${senderId}`;
    await addFile(reference, sourceFile, "source");
    expect(
      (
        await sendUpdate(
          senderId,
          {
            text: `intake:answer:${reference}:source:2`,
            file_reference: sourceFile,
          },
          nextKey(`source-${senderId}`),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          senderId,
          { text: `intake:answer:${reference}:instructions:3` },
          nextKey(`instructions-${senderId}`),
        )
      ).status,
    ).toBe(200);
    const completed = await sendUpdate(
      senderId,
      { text: `intake:answer:${reference}:discount_code:4` },
      nextKey(`discount-${senderId}`),
    );
    expect(completed.status).toBe(200);
    return {
      reference,
      sourceFile,
      draftVersion: completed.body.draft.version as number,
      offerReference: completed.body.price_offer.reference as string,
    };
  };

  const completeProposalEditing = async (senderId: string) => {
    await sendUpdate(
      senderId,
      { kind: "message", text: "/start" },
      nextKey(`start-${senderId}`),
    );
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:proposal_editing" },
      nextKey(`start-edit-${senderId}`),
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const proposalFile = `race-proposal-${senderId}`;
    await addFile(reference, proposalFile, "proposal");
    expect(
      (
        await sendUpdate(
          senderId,
          {
            text: `intake:answer:${reference}:proposal:1`,
            file_reference: proposalFile,
          },
          nextKey(`proposal-${senderId}`),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          senderId,
          {
            text: `intake:answer:${reference}:comments:2`,
            answer: "اصلاحات لازم",
          },
          nextKey(`comments-${senderId}`),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(
          senderId,
          { text: `intake:answer:${reference}:instructions:3` },
          nextKey(`instructions-${senderId}`),
        )
      ).status,
    ).toBe(200);
    const completed = await sendUpdate(
      senderId,
      { text: `intake:answer:${reference}:discount_code:4` },
      nextKey(`discount-${senderId}`),
    );
    expect(completed.status).toBe(200);
    return {
      reference,
      proposalFile,
      draftVersion: completed.body.draft.version as number,
      offerReference: completed.body.price_offer.reference as string,
    };
  };

  try {
    await control("PUT", {
      memberships: {
        [discardedSender]: { status: "member" },
        [raceSender]: { status: "member" },
        [selectedSender]: { status: "member" },
      },
    });

    const discarded = await completePaper(discardedSender, "thesis");
    const discardedResponse = await sendUpdate(
      discardedSender,
      {
        text: `intake:discard:${discarded.reference}:${discarded.draftVersion}`,
      },
      nextKey("discard-before-select"),
    );
    expect(discardedResponse.status).toBe(200);
    expect(discardedResponse.body).toMatchObject({
      view: "intake_discarded",
      draft: {
        reference: discarded.reference,
        status: "discarded",
        version: discarded.draftVersion + 1,
      },
    });

    const lateSelection = await sendUpdate(
      discardedSender,
      { text: `select:${discarded.offerReference}:rush` },
      nextKey("select-after-discard"),
    );
    expect(lateSelection.status).toBe(409);
    expect(lateSelection.body).toMatchObject({
      reason: "price_offer_unavailable",
    });
    const latePricing = await sendUpdate(
      discardedSender,
      { text: `price_offer:${discarded.reference}` },
      nextKey("price-after-discard"),
    );
    expect(latePricing.status).toBe(409);
    expect(latePricing.body).toMatchObject({ reason: "intake_incomplete" });

    const discardedState = await client.query(
      `SELECT o.id::int AS order_id, o.state, d.status AS draft_status,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes,
              (SELECT count(*)::int FROM payments_paymentobligation p
               JOIN quotes_quote q ON q.id = p.quote_id
               WHERE q.order_id = o.id) AS obligations,
              (SELECT count(*)::int FROM orders_intakeanswer a
               JOIN orders_intakedraft d2 ON d2.id = a.draft_id
               WHERE d2.order_id = o.id) AS answers,
              (SELECT count(*)::int FROM orders_filereference f
               WHERE f.order_id = o.id AND f.reference = $2
                 AND f.available = true) AS evidence
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE o.reference = $1`,
      [discarded.reference, discarded.sourceFile],
    );
    expect(discardedState.rows[0]).toMatchObject({
      state: "awaiting_selection",
      draft_status: "discarded",
      quotes: 0,
      obligations: 0,
      evidence: 1,
    });
    expect(discardedState.rows[0].answers).toBeGreaterThan(0);

    const raced = await completePaper(raceSender, "research_project");
    const [raceDiscard, raceSelect] = await Promise.all([
      sendUpdate(
        raceSender,
        {
          text: `intake:discard:${raced.reference}:${raced.draftVersion}`,
        },
        nextKey("race-discard"),
      ),
      sendUpdate(
        raceSender,
        { text: `select:${raced.offerReference}:rush` },
        nextKey("race-select"),
      ),
    ]);
    const raceState = await client.query(
      `SELECT o.id::int AS order_id, o.state, d.status AS draft_status,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes,
              (SELECT count(*)::int FROM payments_paymentobligation p
               JOIN quotes_quote q ON q.id = p.quote_id
               WHERE q.order_id = o.id) AS obligations,
              (SELECT count(*)::int FROM orders_intakeanswer a
               JOIN orders_intakedraft d2 ON d2.id = a.draft_id
               WHERE d2.order_id = o.id) AS answers,
              (SELECT count(*)::int FROM orders_filereference f
               WHERE f.order_id = o.id AND f.reference = $2
                 AND f.available = true) AS evidence
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE o.reference = $1`,
      [raced.reference, raced.sourceFile],
    );
    const race = raceState.rows[0];
    if (race.quotes === 1) {
      expect(raceSelect.status).toBe(200);
      expect(raceSelect.body).toMatchObject({
        view: "quote",
        quote: {
          order_reference: raced.reference,
          option: "rush",
          total: 850,
          duration: 3,
          deposit: 425,
          final_payment: 425,
        },
      });
      expect(race.state).toBe("awaiting_deposit");
      expect(race.obligations).toBe(2);
    } else {
      expect(raceSelect.status).toBe(409);
      expect(raceDiscard.status).toBe(200);
      expect(race.state).not.toBe("awaiting_deposit");
      expect(race.obligations).toBe(0);
    }
    expect(race.draft_status).toBe("discarded");
    expect(race.answers).toBeGreaterThan(0);
    expect(race.evidence).toBe(1);

    const selected = await completeProposalEditing(selectedSender);
    const chosen = await sendUpdate(
      selectedSender,
      { text: `select:${selected.offerReference}:standard` },
      nextKey("select-before-discard"),
    );
    expect(chosen.status).toBe(200);
    const afterQuotedDiscard = await sendUpdate(
      selectedSender,
      {
        text: `intake:discard:${selected.reference}:${selected.draftVersion}`,
      },
      nextKey("discard-after-select"),
    );
    expect(afterQuotedDiscard.status).toBe(200);
    const preserved = await client.query(
      `SELECT o.state,
              (SELECT count(*)::int FROM quotes_quote q
               WHERE q.order_id = o.id) AS quotes,
              (SELECT array_agg(p.kind || ':' || p.amount || ':' || p.status
                                ORDER BY p.kind)
               FROM payments_paymentobligation p
               JOIN quotes_quote q ON q.id = p.quote_id
               WHERE q.order_id = o.id) AS obligations,
              (SELECT count(*)::int FROM orders_intakeanswer a
               JOIN orders_intakedraft d ON d.id = a.draft_id
               WHERE d.order_id = o.id) AS answers,
              (SELECT count(*)::int FROM orders_filereference f
               WHERE f.order_id = o.id AND f.reference = $2
                 AND f.available = true) AS evidence,
              (SELECT count(*)::int FROM orders_syntheticdataconsent c
               WHERE c.order_id = o.id) AS consents
       FROM orders_order o
       WHERE o.reference = $1`,
      [selected.reference, selected.proposalFile],
    );
    expect(preserved.rows[0]).toMatchObject({
      state: "awaiting_deposit",
      quotes: 1,
      obligations: ["deposit:400:unpaid", "final_payment:400:unpaid"],
      evidence: 1,
      consents: 0,
    });
    expect(preserved.rows[0].answers).toBeGreaterThanOrEqual(2);
  } finally {
    await client.end();
  }
}, 30000);
