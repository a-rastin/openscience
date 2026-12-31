import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Title edits require membership, ownership, thesis proposal writing and an editable state without changing rejected Orders", async () => {
  const state = readHarnessState();
  const ownerId = "980501";
  const foreignId = "980502";
  const oldTitle = "عنوان قدیمی 980501";
  const validTitle = "عنوان معتبر جدید 980501";
  const otherOldTitle = "عنوان طرح پژوهشی 980501";
  const acceptedOldTitle = "عنوان پذیرفته‌شده 980501";
  const declinedOldTitle = "عنوان ردشده 980501";
  const discardedOldTitle = "عنوان فرم لغوشده 980501";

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
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const setMembership = async (ownerStatus: string) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberships: {
          [ownerId]: { status: ownerStatus },
          [foreignId]: { status: "member" },
        },
      }),
    });
    expect(response.status).toBe(200);
  };

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    await setMembership("member");
    await sendUpdate(ownerId, { kind: "message", text: "/start" }, "start-owner-980501");
    await sendUpdate(foreignId, { kind: "message", text: "/start" }, "start-foreign-980502");

    const owner = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [ownerId],
    );
    const foreign = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [foreignId],
    );
    const ownerCustomerId = owner.rows[0].id as number;

    const seedOrder = async (options: {
      reference: string;
      title: string;
      state: string;
      offering?: string;
      version: number;
      customerId?: number;
    }) => {
      const customerId = options.customerId ?? ownerCustomerId;
      const inserted = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
         VALUES ($1, $2, $3, '', $4, $5, $6, TRUE) RETURNING id`,
        [
          customerId,
          options.reference,
          options.title,
          options.state,
          options.offering ?? "thesis_proposal",
          options.version,
        ],
      );
      const orderId = inserted.rows[0].id as number;
      const draft = await client.query(
        `INSERT INTO orders_intakedraft
           (customer_id, order_id, reference, offering, current_step, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'completed', 'completed', now(), now()) RETURNING id`,
        [
          customerId,
          orderId,
          `draft-${options.reference}`,
          options.offering ?? "thesis_proposal",
        ],
      );
      await client.query(
        "INSERT INTO orders_intakeanswer (draft_id, field, value) VALUES ($1, 'title', $2::jsonb)",
        [draft.rows[0].id, JSON.stringify(options.title)],
      );
      return { orderId, draftId: draft.rows[0].id as number };
    };

    const editable = await seedOrder({
      reference: "title-access-980501",
      title: oldTitle,
      state: "awaiting_review",
      version: 3,
    });
    const otherOffering = await seedOrder({
      reference: "title-access-other-980501",
      title: otherOldTitle,
      state: "awaiting_review",
      offering: "research_proposal",
      version: 1,
    });
    const accepted = await seedOrder({
      reference: "title-access-accepted-980501",
      title: acceptedOldTitle,
      state: "accepted",
      version: 2,
    });
    const declined = await seedOrder({
      reference: "title-access-declined-980501",
      title: declinedOldTitle,
      state: "declined",
      version: 2,
    });
    const discarded = await seedOrder({
      reference: "title-access-discarded-980501",
      title: discardedOldTitle,
      state: "intake",
      version: 1,
    });
    await client.query(
      "UPDATE orders_intakedraft SET status = 'discarded', discarded_at = now() WHERE id = $1",
      [discarded.draftId],
    );

    const answerTitle = async (draftId: number) => {
      const result = await client.query(
        "SELECT value #>> '{}' AS title FROM orders_intakeanswer WHERE draft_id = $1 AND field = 'title'",
        [draftId],
      );
      return result.rows[0]?.title;
    };
    const storedOrder = async (orderId: number) => {
      const result = await client.query(
        "SELECT title, version FROM orders_order WHERE id = $1",
        [orderId],
      );
      return result.rows[0];
    };
    const before = {
      editable: await storedOrder(editable.orderId),
      other: await storedOrder(otherOffering.orderId),
      accepted: await storedOrder(accepted.orderId),
      declined: await storedOrder(declined.orderId),
      discarded: await storedOrder(discarded.orderId),
    };
    expect(before.editable).toEqual({ title: oldTitle, version: 3 });

    await setMembership("left");
    const departed = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: `edit_title:${"title-access-980501"}:3`,
        title: "عنوان بدون عضویت 980501",
      },
      "edit-departed-980501",
    );
    expect(departed.status).toBe(403);
    expect(departed.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    expect(JSON.stringify(departed.body)).not.toContain(oldTitle);
    expect(await storedOrder(editable.orderId)).toEqual(before.editable);
    expect(await answerTitle(editable.draftId)).toBe(oldTitle);
    await setMembership("member");

    const foreignEdit = await sendUpdate(
      foreignId,
      {
        kind: "callback",
        text: "edit_title:title-access-980501:3",
        title: "عنوان بیگانه 980501",
      },
      "edit-foreign-980502",
    );
    expect(foreignEdit.status).toBe(404);
    expect(foreignEdit.body).toEqual({
      reason: "order_not_found",
      action: "return_to_main_menu",
    });
    expect(JSON.stringify(foreignEdit.body)).not.toContain(oldTitle);
    expect(JSON.stringify(foreignEdit.body)).not.toContain("version");
    expect(await storedOrder(editable.orderId)).toEqual(before.editable);
    expect(await answerTitle(editable.draftId)).toBe(oldTitle);

    const blank = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: "edit_title:title-access-980501:3",
        title: "   ",
      },
      "edit-blank-980501",
    );
    expect(blank.status).toBe(400);
    expect(blank.body).toEqual({
      reason: "invalid_title_edit",
      action: "open_order_detail",
    });
    expect(await storedOrder(editable.orderId)).toEqual(before.editable);
    expect(await answerTitle(editable.draftId)).toBe(oldTitle);

    const overlong = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: "edit_title:title-access-980501:3",
        title: "ب".repeat(256),
      },
      "edit-overlong-980501",
    );
    expect(overlong.status).toBe(400);
    expect(overlong.body).toEqual({
      reason: "invalid_title_edit",
      action: "open_order_detail",
    });
    expect(await storedOrder(editable.orderId)).toEqual(before.editable);
    expect(await answerTitle(editable.draftId)).toBe(oldTitle);

    const otherEdit = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: "edit_title:title-access-other-980501:1",
        title: "عنوان جعلی طرح 980501",
      },
      "edit-other-offering-980501",
    );
    expect(otherEdit.status).toBe(409);
    expect(otherEdit.body).toEqual({
      reason: "title_locked",
      action: "open_order_detail",
      order: {
        reference: "title-access-other-980501",
        title: otherOldTitle,
        version: 1,
      },
    });
    expect(await storedOrder(otherOffering.orderId)).toEqual(before.other);
    expect(await answerTitle(otherOffering.draftId)).toBe(otherOldTitle);

    for (const [order, reference, title, version, key] of [
      [accepted, "title-access-accepted-980501", acceptedOldTitle, 2, "edit-accepted-980501"],
      [declined, "title-access-declined-980501", declinedOldTitle, 2, "edit-declined-980501"],
    ] as const) {
      const locked = await sendUpdate(
        ownerId,
        {
          kind: "callback",
          text: `edit_title:${reference}:${version}`,
          title: "عنوان تغییر قفل‌شده 980501",
        },
        key,
      );
      expect(locked.status).toBe(409);
      expect(locked.body).toEqual({
        reason: "title_locked",
        action: "open_order_detail",
        order: { reference, title, version },
      });
      expect(await storedOrder(order.orderId)).toEqual({ title, version });
      expect(await answerTitle(order.draftId)).toBe(title);
    }

    const discardedEdit = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: "edit_title:title-access-discarded-980501:1",
        title: "عنوان فرم لغوشده جدید 980501",
      },
      "edit-discarded-980501",
    );
    expect(discardedEdit.status).toBe(409);
    expect(discardedEdit.body).toEqual({
      reason: "title_locked",
      action: "open_order_detail",
      order: {
        reference: "title-access-discarded-980501",
        title: discardedOldTitle,
        version: 1,
      },
    });
    expect(await storedOrder(discarded.orderId)).toEqual(before.discarded);
    expect(await answerTitle(discarded.draftId)).toBe(discardedOldTitle);

    const valid = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: "edit_title:title-access-980501:3",
        title: validTitle,
      },
      "edit-valid-980501",
    );
    expect(valid.status).toBe(200);
    expect(valid.body.order).toMatchObject({
      reference: "title-access-980501",
      title: validTitle,
      version: 4,
    });
    expect(await storedOrder(editable.orderId)).toEqual({
      title: validTitle,
      version: 4,
    });
    expect(await answerTitle(editable.draftId)).toBe(validTitle);

    const foreignRow = await client.query(
      "SELECT count(*)::int AS count FROM orders_order WHERE customer_id = $1",
      [foreign.rows[0].id],
    );
    expect(foreignRow.rows).toEqual([{ count: 0 }]);
  } finally {
    await client.end();
  }
}, 30_000);
