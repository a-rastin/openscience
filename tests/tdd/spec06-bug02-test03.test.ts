import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

const root = fileURLToPath(new URL("../../", import.meta.url));

function runBotHelper(
  config: Record<string, unknown>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const python = join(root, ".venv/bin/python");
  const script = join(root, "tests/harness/precheckout_bot.py");
  return new Promise((resolve, reject) => {
    const child = spawn(python, [script, JSON.stringify(config)], {
      cwd: root,
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

test("A delayed pre-checkout response after PostgreSQL commits approval surfaces the attempt in reconciliation while rejecting Telegram safely", async () => {
  const state = readHarnessState();
  const senderId = "960431";
  const reference = "opaque-order-960431";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    sender: string,
    body: Record<string, unknown>,
    updateId?: number,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
        ...(updateId === undefined ? {} : { update_id: updateId }),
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

  let proxy: ReturnType<typeof createServer> | undefined;

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پروپوزال', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [order.rows[0].id],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:TIMEOUT100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate(senderId, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;

    let delayed = false;
    let committedBeforeTimeout: Record<string, unknown> | undefined;
    const proxyUrl = await new Promise<string>((resolve, reject) => {
      proxy = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(request.headers)) {
            if (
              typeof value === "string" &&
              key !== "host" &&
              key !== "content-length"
            ) {
              headers[key] = value;
            }
          }
          const isDelayedPrecheckout =
            body.kind === "pre_checkout_query" && !delayed;
          if (isDelayedPrecheckout) delayed = true;
          const upstream = await fetch(`${state.baseUrl}${request.url}`, {
            method: request.method,
            headers,
            body: raw || undefined,
          });
          const upstreamBody = await upstream.text();
          if (isDelayedPrecheckout) {
            const row = await client.query(
              `SELECT status, approval_delivery, approved_at
               FROM payments_paymentattempt
               WHERE reference = $1`,
              [attemptReference],
            );
            committedBeforeTimeout = row.rows[0] as Record<string, unknown>;
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
          if (!response.destroyed && !response.writableEnded) {
            const responseHeaders: Record<string, string> = {
              "Content-Type":
                upstream.headers.get("content-type") ?? "application/json",
            };
            const updateStatus = upstream.headers.get(
              "x-telegram-update-status",
            );
            if (updateStatus) {
              responseHeaders["X-Telegram-Update-Status"] = updateStatus;
            }
            response.writeHead(upstream.status, responseHeaders);
            response.end(upstreamBody);
          }
        } catch (error) {
          if (!response.destroyed && !response.writableEnded) {
            response.writeHead(502, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ detail: String(error) }));
          }
        }
      });
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", () => {
        const address = proxy!.address();
        if (typeof address === "string" || address === null) {
          reject(new Error("could not determine proxy port"));
          return;
        }
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });

    const helper = await runBotHelper({
      base_url: proxyUrl,
      token: state.botApiToken,
      sender_id: senderId,
      query_id: "pre-960431",
      total_amount: 325,
      invoice_payload: payload,
      update_id: 9604311,
      timeout: 0.25,
    });
    expect(helper.code, helper.stderr).toBe(0);
    const output = JSON.parse(helper.stdout) as {
      answers: Array<Record<string, unknown>>;
    };
    expect(output.answers).toHaveLength(1);
    expect(output.answers[0]).toMatchObject({
      pre_checkout_query_id: "pre-960431",
      ok: false,
    });
    expect(output.answers[0].error_message).toEqual(expect.any(String));

    expect(committedBeforeTimeout).toMatchObject({
      status: "active",
      approval_delivery: "pending",
    });
    expect(committedBeforeTimeout?.approved_at).not.toBeNull();

    const attempt = await client.query(
      `SELECT att.status AS attempt_status,
              att.approval_delivery,
              att.approved_at IS NOT NULL AS approved,
              ob.status AS obligation_status,
              ord.state AS order_state,
              al.status AS allocation_status
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       LEFT JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(attempt.rows).toEqual([
      {
        attempt_status: "pending",
        approval_delivery: "unknown",
        approved: true,
        obligation_status: "unpaid",
        order_state: "awaiting_deposit",
        allocation_status: "allocated",
      },
    ]);

    const cases = await client.query(
      `SELECT kind, reason, status, purpose, amount::int AS amount,
              currency, invoice_payload, evidence
       FROM payments_paymentreconciliationcase
       WHERE attempt_id = (
         SELECT id FROM payments_paymentattempt WHERE reference = $1
       )`,
      [attemptReference],
    );
    expect(cases.rows).toHaveLength(1);
    expect(cases.rows[0]).toMatchObject({
      kind: "attempt_uncertain",
      reason: "approval_delivery_unknown",
      status: "pending",
      purpose: "deposit",
      amount: 325,
      currency: "XTR",
      invoice_payload: payload,
      evidence: {
        query_id: "pre-960431",
        telegram_update_id: 9604311,
      },
    });

    const cancelled = await runOutbox([
      "payment-cancel",
      "--telegram-id",
      senderId,
      "--attempt-reference",
      attemptReference,
    ]);
    expect(cancelled.code).toBe(2);
    expect(JSON.parse(cancelled.stdout)).toMatchObject({
      error: "AttemptAlreadyApproved",
    });
    const expired = await runOutbox([
      "payment-expire",
      "--telegram-id",
      senderId,
      "--attempt-reference",
      attemptReference,
    ]);
    expect(expired.code).toBe(0);
    expect(JSON.parse(expired.stdout)).toMatchObject({ status: "pending" });

    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100]);
  } finally {
    if (proxy) {
      await new Promise<void>((resolve) => {
        proxy!.close(() => resolve());
        proxy!.closeAllConnections();
      });
    }
    await client.end();
  }
}, 30_000);
