import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

async function dropResponseAfterCommit(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const proxy = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const upstream = await fetch(url, {
          method: "POST",
          headers: Object.fromEntries(
            Object.entries(request.headers).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
          body: Buffer.concat(chunks),
        });
        await upstream.text();
        response.socket?.destroy();
      } catch (error) {
        response.socket?.destroy();
        reject(error);
      }
    });
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      const { port } = proxy.address() as AddressInfo;
      fetch(`http://127.0.0.1:${port}/private/v1/updates/`, {
        method: "POST",
        headers,
        body,
      }).then(
        () => reject(new Error("expected the response to be dropped")),
        () => {
          proxy.close();
          resolve();
        },
      );
    });
  });
}

test("Timeout after commit and temporary failure before commit retry with the original key and input and change the Order once", async () => {
  const state = readHarnessState();
  const committedId = "840431";
  const failedId = "840432";
  const committedReference = "opaque-order-840431";
  const failedReference = "opaque-order-840432";
  const committedInitial = "عنوان اولیه 840431";
  const committedTitle = "عنوان ذخیره‌شده 840431";
  const failedInitial = "عنوان اولیه 840432";
  const failedTitle = "عنوان تلاش مجدد 840432";

  const control = async (memberships: Record<string, Record<string, unknown>>) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships }),
    });
    expect(response.status).toBe(200);
  };

  const requestParts = (
    senderId: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => ({
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": senderId,
      "Idempotency-Key": retryKey,
      ...(typeof body.update_id === "number"
        ? { "X-Telegram-Update-Id": String(body.update_id) }
        : {}),
    },
    body: JSON.stringify({
      display_name: `مشتری ${senderId}`,
      chat_type: "private",
      ...body,
    }),
  });

  const sendUpdate = async (
    senderId: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const parts = requestParts(senderId, body, retryKey);
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      ...parts,
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body: await response.json(),
    };
  };

  await control({});
  expect(
    (
      await sendUpdate(
        committedId,
        { kind: "message", text: "/start" },
        "start-840431",
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await sendUpdate(
        failedId,
        { kind: "message", text: "/start" },
        "start-840432",
      )
    ).status,
  ).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    for (const [senderId, reference, title] of [
      [committedId, committedReference, committedInitial],
      [failedId, failedReference, failedInitial],
    ]) {
      const customer = await client.query(
        "SELECT id FROM access_customer WHERE telegram_id = $1",
        [senderId],
      );
      expect(customer.rows).toHaveLength(1);
      await client.query(
        "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [
          customer.rows[0].id,
          reference,
          title,
          "",
          "awaiting_review",
          "thesis_proposal",
          1,
        ],
      );
    }

    const committedBody = {
      update_id: 240431,
      kind: "callback",
      text: `edit_title:${committedReference}:1`,
      title: committedTitle,
    };
    const committedKey = "retry-840431-timeout";
    const committedParts = requestParts(
      committedId,
      committedBody,
      committedKey,
    );
    await dropResponseAfterCommit(
      `${state.baseUrl}/private/v1/updates/`,
      committedParts.headers,
      committedParts.body,
    );

    const committedRetry = await sendUpdate(
      committedId,
      committedBody,
      committedKey,
    );
    expect(committedRetry.status).toBe(200);
    expect(committedRetry.headers["x-telegram-update-status"]).toBe("completed");
    expect(committedRetry.body).toMatchObject({
      order: {
        reference: committedReference,
        title: committedTitle,
        version: 2,
      },
    });
    const committedStored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [committedReference],
    );
    expect(committedStored.rows).toEqual([
      { title: committedTitle, version: 2 },
    ]);

    await control({ [failedId]: { mode: "timeout" } });
    const failedBody = {
      update_id: 240432,
      kind: "callback",
      text: `edit_title:${failedReference}:1`,
      title: failedTitle,
    };
    const failedKey = "retry-840432-precommit";
    const failed = await sendUpdate(failedId, failedBody, failedKey);
    expect(failed.status).toBe(503);
    expect(failed.headers["x-telegram-update-status"]).toBe("failed");
    expect(failed.body).toMatchObject({
      reason: "membership_check_unavailable",
      action: "retry_membership_check",
    });
    const pending = await client.query(
      "SELECT completed_at, result FROM access_updateinbox WHERE update_id = $1",
      [failedBody.update_id],
    );
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0].completed_at).toBeNull();
    expect(pending.rows[0].result).toBeNull();
    const unchanged = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [failedReference],
    );
    expect(unchanged.rows).toEqual([{ title: failedInitial, version: 1 }]);

    await control({ [failedId]: { status: "member" } });
    const retried = await sendUpdate(failedId, failedBody, failedKey);
    expect(retried.status).toBe(200);
    expect(retried.headers["x-telegram-update-status"]).toBe("completed");
    expect(retried.body).toMatchObject({
      order: {
        reference: failedReference,
        title: failedTitle,
        version: 2,
      },
    });
    const completed = await client.query(
      "SELECT completed_at, result FROM access_updateinbox WHERE update_id = $1",
      [failedBody.update_id],
    );
    expect(completed.rows).toHaveLength(1);
    expect(completed.rows[0].completed_at).not.toBeNull();
    expect(completed.rows[0].result).toMatchObject({
      order: { reference: failedReference, title: failedTitle, version: 2 },
    });
    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [failedReference],
    );
    expect(stored.rows).toEqual([{ title: failedTitle, version: 2 }]);
  } finally {
    await control({});
    await client.end();
  }
});
