import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { harnessStatePath, type HarnessState } from "./state";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = join(root, ".venv/bin/python");
const containerRuntime = process.env.OPENSCIENCE_TEST_OCI ?? "docker";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "string" || address === null) {
        reject(new Error("could not determine free port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForPostgres(connection: pg.ClientConfig): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client(connection);
    try {
      await client.connect();
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`PostgreSQL did not become ready: ${String(lastError)}`);
}

async function waitForServer(baseUrl: string, server: ChildProcess, logFile: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Django exited with ${server.exitCode}. See ${logFile}`);
    }
    try {
      await fetch(baseUrl);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Django did not become ready: ${String(lastError)}. See ${logFile}`);
}

function stopServer(server: ChildProcess | undefined): Promise<void> {
  if (!server || server.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.kill("SIGKILL");
      resolve();
    }, 5_000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill("SIGTERM");
  });
}

function removeContainer(name: string | undefined): void {
  if (!name) return;
  spawnSync(containerRuntime, ["rm", "-f", name], { stdio: "ignore" });
}

async function readRawBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function proxyDashboardRequest(
  request: IncomingMessage,
  response: import("node:http").ServerResponse,
  serverBaseUrl: string,
  dashboardBaseUrl: string,
): void {
  const path = new URL(request.url ?? "/", dashboardBaseUrl).pathname;
  const allowed =
    path === "/admin" ||
    path.startsWith("/admin/") ||
    path === "/static" ||
    path.startsWith("/static/");
  if (!allowed) {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("Not found");
    return;
  }
  const upstream = httpRequest(
    new URL(request.url ?? "/", serverBaseUrl),
    {
      method: request.method,
      headers: {
        ...request.headers,
        "x-forwarded-proto": "https",
      },
    },
    (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.headers,
      );
      upstreamResponse.pipe(response);
    },
  );
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
}

async function readRequestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(request)).toString("utf8");
  if (!raw) return {};
  if (String(request.headers["content-type"] ?? "").includes("application/json")) {
    return JSON.parse(raw);
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function parseMultipart(
  contentType: string,
  raw: Buffer,
): {
  fields: Record<string, string>;
  files: Record<string, { fileName: string; content: Buffer }>;
} {
  const boundaryMatch = contentType.match(/boundary="?([^";]+)"?/);
  const fields: Record<string, string> = {};
  const files: Record<string, { fileName: string; content: Buffer }> = {};
  if (!boundaryMatch) return { fields, files };
  const delimiter = Buffer.from(`--${boundaryMatch[1]}`);
  let position = raw.indexOf(delimiter);
  while (position >= 0) {
    const start = position + delimiter.length;
    if (raw.subarray(start, start + 2).toString() === "--") break;
    const next = raw.indexOf(delimiter, start);
    if (next < 0) break;
    let part = raw.subarray(start, next);
    if (part.subarray(0, 2).toString() === "\r\n") part = part.subarray(2);
    if (part.subarray(part.length - 2).toString() === "\r\n") {
      part = part.subarray(0, part.length - 2);
    }
    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd >= 0) {
      const headerText = part.subarray(0, headerEnd).toString("utf8");
      const content = part.subarray(headerEnd + 4);
      const name = headerText.match(/name="([^"]+)"/)?.[1];
      const fileName = headerText.match(/filename="([^"]*)"/)?.[1];
      if (name && fileName !== undefined) {
        files[name] = { fileName, content };
      } else if (name) {
        fields[name] = content.toString("utf8");
      }
    }
    position = next;
  }
  return { fields, files };
}

function waitBeforeActing(request: IncomingMessage, delayMs: number): Promise<boolean> {
  if (delayMs <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const socket = request.socket;
    let settled = false;
    const finish = (acted: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("close", onClose);
      resolve(acted);
    };
    const onClose = () => finish(false);
    const timer = setTimeout(() => finish(true), delayMs);
    socket.once("close", onClose);
  });
}

export default async function setup(): Promise<() => Promise<void>> {
  if (!existsSync(python)) {
    throw new Error(`Missing ${python}; run uv sync first`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), "openscience-harness-"));
  const logFile = join(tempDir, "django.log");
  const clockFile = join(tempDir, "clock.json");
  const walletStateFile = join(tempDir, "wallet.json");
  writeFileSync(
    walletStateFile,
    JSON.stringify({ codes: {}, calls: [], idempotent: {}, grants: 0 }),
  );
  const suffix = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const containerName = `openscience-test-pg-${suffix}`;
  const database = {
    host: "127.0.0.1",
    port: await freePort(),
    name: "openscience_test",
    user: "openscience",
    password: randomBytes(16).toString("hex"),
  };
  const botApiToken = randomBytes(24).toString("hex");
  const telegramBotId = 9900001;
  const telegramBotToken = `${telegramBotId}:${randomBytes(24).toString("hex")}`;
  const telegramBotUsername = "openscience_harness_bot";
  let telegramWebhookUrl = "";
  const publicChannelId = "-1001234567890";
  const publicChannelJoinUrl = "https://t.me/openscience_test_channel";
  const staffChannelId = "-1009876543210";
  const privateDocumentRoot = join(tempDir, "private-documents");
  const telegramMemberships = new Map<string, Record<string, unknown>>();
  const telegramCalls: Array<{ chatId: string; userId: string }> = [];
  const telegramMessages: Array<{ chatId: string; text: string }> = [];
  const telegramDocuments: Array<{ chatId: string; document: string }> = [];
  const telegramDocumentUploads: Array<{
    chatId: string;
    caption: string;
    fileName: string;
    contentBase64: string;
  }> = [];
  const telegramFiles = new Map<string, Buffer>();
  const telegramFileSizes = new Map<string, number | null>();
  const telegramRefunds: Array<{
    userId: string;
    telegramPaymentChargeId: string;
  }> = [];
  const telegramStarTransactions: Array<Record<string, unknown>> = [];
  let telegramUpdates: Array<{ update_id: number }> = [];
  let telegramStarTransactionCalls = 0;
  const telegramDeletedMessages: Array<{
    chatId: string;
    messageId: number;
  }> = [];
  let telegramDeleteMode = "success";
  const celeryQueue: Array<Record<string, unknown>> = [];
  let queueUnavailable = false;
  let telegramSendDelayMs = 0;
  let telegramStarTransactionDelaysMs: number[] = [];
  let telegramStarTransactionsInFlight = 0;
  let telegramResponseMode = "success";
  let telegramRetryAfter = 30;
  let telegramMessageDate = Math.floor(Date.now() / 1000);
  let telegramSequence: string[] = [];
  let telegramInFlight = 0;
  const nextTelegramAction = () => {
    if (telegramResponseMode === "sequence") {
      return telegramSequence.shift() ?? "success";
    }
    return telegramResponseMode;
  };
  let telegramServer: ReturnType<typeof createHttpServer> | undefined;
  let dashboardServer: ReturnType<typeof createHttpsServer> | undefined;
  let server: ChildProcess | undefined;
  let restartDjango: ((walletMode: string) => Promise<void>) | undefined;

  const teardown = async () => {
    await stopServer(server);
    if (dashboardServer?.listening) {
      await new Promise<void>((resolve) => dashboardServer!.close(() => resolve()));
    }
    if (telegramServer?.listening) {
      await new Promise<void>((resolve) => telegramServer!.close(() => resolve()));
    }
    removeContainer(containerName);
    try {
      unlinkSync(harnessStatePath());
    } catch {}
    rmSync(tempDir, { recursive: true, force: true });
  };

  try {
    const run = spawnSync(
      containerRuntime,
      [
        "run",
        "--rm",
        "--pull=never",
        "-d",
        "--name",
        containerName,
        "-e",
        `POSTGRES_USER=${database.user}`,
        "-e",
        `POSTGRES_PASSWORD=${database.password}`,
        "-e",
        `POSTGRES_DB=${database.name}`,
        "-p",
        `127.0.0.1:${database.port}:5432`,
        "postgres:17",
      ],
      { encoding: "utf8" },
    );
    if (run.status !== 0) {
      throw new Error(`Failed to start PostgreSQL: ${run.stderr}`);
    }

    const connection = {
      host: database.host,
      port: database.port,
      database: database.name,
      user: database.user,
      password: database.password,
    };
    await waitForPostgres(connection);

    const telegramApiBaseUrl = `http://127.0.0.1:${await freePort()}`;
    telegramServer = createHttpServer(async (request, response) => {
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      try {
        const url = new URL(request.url ?? "/", telegramApiBaseUrl);
        if (url.pathname === "/__control") {
          if (request.method === "PUT") {
            const payload = await readRequestBody(request);
            const memberships = (payload.memberships ?? {}) as Record<string, Record<string, unknown>>;
            telegramMemberships.clear();
            for (const [userId, membership] of Object.entries(memberships)) {
              telegramMemberships.set(userId, membership);
            }
            telegramCalls.length = 0;
            telegramMessages.length = 0;
            telegramDocuments.length = 0;
            telegramDocumentUploads.length = 0;
            telegramFiles.clear();
            telegramFileSizes.clear();
            for (const [id, value] of Object.entries(payload.files ?? {})) {
              const file =
                value && typeof value === "object"
                  ? (value as { content?: unknown; size?: unknown })
                  : { content: value };
              const content = Buffer.from(String(file.content ?? ""), "base64");
              telegramFiles.set(id, content);
              let size: number | null = content.length;
              if (value && typeof value === "object") {
                if (file.size === null) size = null;
                else if (file.size !== undefined) size = Number(file.size);
              }
              telegramFileSizes.set(id, size);
            }
            telegramRefunds.length = 0;
            telegramStarTransactions.length = 0;
            telegramUpdates = [];
            telegramStarTransactionCalls = 0;
            telegramDeletedMessages.length = 0;
            telegramDeleteMode = "success";
            celeryQueue.length = 0;
            queueUnavailable = false;
            telegramSendDelayMs = 0;
            telegramStarTransactionDelaysMs = [];
            telegramStarTransactionsInFlight = 0;
            telegramResponseMode = "success";
            telegramRetryAfter = 30;
            telegramMessageDate = Math.floor(Date.now() / 1000);
            telegramSequence = [];
            telegramInFlight = 0;
            telegramWebhookUrl = "";
            try {
              unlinkSync(clockFile);
            } catch {}
            send(200, { ok: true });
            return;
          }
          if (request.method === "GET") {
            send(200, {
              calls: telegramCalls,
              messages: telegramMessages,
              documents: telegramDocuments,
              documentUploads: telegramDocumentUploads,
              refunds: telegramRefunds,
              starTransactionCalls: telegramStarTransactionCalls,
              starTransactionsInFlight: telegramStarTransactionsInFlight,
              deletedMessages: telegramDeletedMessages,
              queue: celeryQueue,
              inFlight: telegramInFlight,
            });
            return;
          }
        }
        if (url.pathname === "/__control/clock" && request.method === "PUT") {
          const payload = await readRequestBody(request);
          try {
            if (payload.now === null || payload.now === undefined) {
              unlinkSync(clockFile);
            } else {
              writeFileSync(clockFile, JSON.stringify({ now: payload.now }));
            }
          } catch {}
          send(200, { ok: true });
          return;
        }
        if (url.pathname === "/__control/queue" && request.method === "PUT") {
          const payload = await readRequestBody(request);
          queueUnavailable = payload.unavailable === true;
          if (payload.clear === true) celeryQueue.length = 0;
          send(200, { ok: true });
          return;
        }
        if (url.pathname === "/__control/telegram" && request.method === "PUT") {
          const payload = await readRequestBody(request);
          if (typeof payload.sendDelayMs === "number") {
            telegramSendDelayMs = payload.sendDelayMs;
          }
          if (typeof payload.deleteMode === "string") {
            telegramDeleteMode = payload.deleteMode;
          }
          if (Array.isArray(payload.sequence)) {
            telegramSequence = payload.sequence.map((value) => String(value));
            telegramResponseMode = "sequence";
          }
          if (typeof payload.mode === "string") {
            telegramResponseMode = payload.mode;
            if (payload.mode !== "sequence") telegramSequence = [];
          }
          if (typeof payload.webhookUrl === "string") {
            telegramWebhookUrl = payload.webhookUrl;
          }
          if (typeof payload.retryAfter === "number") {
            telegramRetryAfter = payload.retryAfter;
          }
          if ("messageDate" in payload) {
            if (payload.messageDate === null || payload.messageDate === undefined) {
              telegramMessageDate = Math.floor(Date.now() / 1000);
            } else if (typeof payload.messageDate === "number") {
              telegramMessageDate = Math.floor(payload.messageDate);
            } else if (typeof payload.messageDate === "string") {
              const parsed = Date.parse(payload.messageDate);
              if (!Number.isNaN(parsed)) {
                telegramMessageDate = Math.floor(parsed / 1000);
              }
            }
          }
          if (Array.isArray(payload.starTransactions)) {
            telegramStarTransactions.length = 0;
            for (const item of payload.starTransactions) {
              if (item && typeof item === "object") {
                telegramStarTransactions.push(
                  item as Record<string, unknown>,
                );
              }
            }
          }
          if (Array.isArray(payload.updates)) {
            telegramUpdates = payload.updates;
          }
          if (Array.isArray(payload.starTransactionDelaysMs)) {
            telegramStarTransactionDelaysMs = payload.starTransactionDelaysMs.map(
              (value) => Number(value) || 0,
            );
          }
          if (payload.clearMessages === true) telegramMessages.length = 0;
          send(200, { ok: true });
          return;
        }
        if (url.pathname === "/__valkey/enqueue" && request.method === "POST") {
          const payload = await readRequestBody(request);
          if (queueUnavailable) {
            send(503, { ok: false, error: "valkey unavailable" });
            return;
          }
          celeryQueue.push(payload);
          send(200, { ok: true });
          return;
        }
        if (url.pathname === `/bot${telegramBotToken}/getFile`) {
          const { file_id } = await readRequestBody(request);
          const id = String(file_id);
          const file = telegramFiles.get(id);
          if (!file) send(400, { ok: false });
          else {
            const fileSize = telegramFileSizes.get(id);
            send(200, {
              ok: true,
              result: {
                file_path: id,
                ...(fileSize === null || fileSize === undefined
                  ? {}
                  : { file_size: fileSize }),
              },
            });
          }
          return;
        }
        if (url.pathname.startsWith(`/file/bot${telegramBotToken}/`)) {
          const file = telegramFiles.get(url.pathname.split("/").at(-1) ?? "");
          if (!file) send(404, { ok: false });
          else response.writeHead(200, { "Content-Length": file.length }).end(file);
          return;
        }
        if (url.pathname.endsWith("/sendMessage")) {
          const body = request.method === "POST" ? await readRequestBody(request) : {};
          telegramInFlight += 1;
          try {
            if (!(await waitBeforeActing(request, telegramSendDelayMs))) return;
            const action = nextTelegramAction();
            if (action === "rate_limit") {
              send(429, {
                ok: false,
                error_code: 429,
                description: "Too Many Requests",
                parameters: { retry_after: telegramRetryAfter },
              });
              return;
            }
            if (action === "server_error") {
              send(500, {
                ok: false,
                error_code: 500,
                description: "Internal Server Error",
              });
              return;
            }
            if (action === "confirmed_failure") {
              send(400, {
                ok: false,
                error_code: 400,
                description: "Bad Request",
              });
              return;
            }
            const chatId = String(body.chat_id ?? url.searchParams.get("chat_id") ?? "");
            const text = String(body.text ?? url.searchParams.get("text") ?? "");
            telegramMessages.push({ chatId, text });
            if (action === "drop_after_act") {
              request.socket.destroy();
              return;
            }
            send(200, {
              ok: true,
              result: {
                message_id: telegramMessages.length,
                chat: { id: Number(chatId) },
                text,
              },
            });
          } finally {
            telegramInFlight -= 1;
          }
          return;
        }
        if (url.pathname.endsWith("/sendDocument")) {
          const contentType = String(request.headers["content-type"] ?? "");
          const multipart =
            request.method === "POST" && contentType.includes("multipart/form-data")
              ? parseMultipart(contentType, await readRawBody(request))
              : null;
          const body = multipart
            ? {}
            : request.method === "POST"
              ? await readRequestBody(request)
              : {};
          telegramInFlight += 1;
          try {
            if (!(await waitBeforeActing(request, telegramSendDelayMs))) return;
            const action = nextTelegramAction();
            if (action === "rate_limit") {
              send(429, {
                ok: false,
                error_code: 429,
                description: "Too Many Requests",
                parameters: { retry_after: telegramRetryAfter },
              });
              return;
            }
            if (action === "server_error") {
              send(500, {
                ok: false,
                error_code: 500,
                description: "Internal Server Error",
              });
              return;
            }
            if (action === "confirmed_failure") {
              send(400, {
                ok: false,
                error_code: 400,
                description: "Bad Request",
              });
              return;
            }
            const chatId = String(
              (multipart ? multipart.fields.chat_id : body.chat_id) ??
                url.searchParams.get("chat_id") ??
                "",
            );
            if (multipart) {
              const file = multipart.files.document;
              if (!file) {
                send(400, { ok: false, error_code: 400, description: "document missing" });
                return;
              }
              telegramDocumentUploads.push({
                chatId,
                caption: String(multipart.fields.caption ?? ""),
                fileName: file.fileName,
                contentBase64: file.content.toString("base64"),
              });
              if (action === "drop_after_act") {
                request.socket.destroy();
                return;
              }
              send(200, {
                ok: true,
                result: {
                  message_id: telegramMessages.length + telegramDocuments.length + telegramDocumentUploads.length,
                  date: telegramMessageDate,
                  chat: { id: Number(chatId) },
                  document: { file_id: `upload-${telegramDocumentUploads.length}`, file_name: file.fileName },
                },
              });
              return;
            }
            const document = String(body.document ?? url.searchParams.get("document") ?? "");
            telegramDocuments.push({ chatId, document });
            if (action === "drop_after_act") {
              request.socket.destroy();
              return;
            }
            send(200, {
              ok: true,
              result: {
                message_id: telegramMessages.length + telegramDocuments.length,
                date: telegramMessageDate,
                chat: { id: Number(chatId) },
                document,
              },
            });
          } finally {
            telegramInFlight -= 1;
          }
          return;
        }
        if (url.pathname.endsWith("/deleteMessage")) {
          const body =
            request.method === "POST" ? await readRequestBody(request) : {};
          if (telegramDeleteMode === "timeout") {
            request.socket.destroy();
            return;
          }
          if (telegramDeleteMode === "denied") {
            send(400, {
              ok: false,
              error_code: 400,
              description: "Bad Request: message can't be deleted",
            });
            return;
          }
          if (telegramDeleteMode === "server_error") {
            send(500, {
              ok: false,
              error_code: 500,
              description: "Internal Server Error",
            });
            return;
          }
          const chatId = String(body.chat_id ?? "");
          const messageId = Number(body.message_id ?? 0);
          telegramDeletedMessages.push({ chatId, messageId });
          send(200, { ok: true, result: true });
          return;
        }
        if (url.pathname === `/bot${telegramBotToken}/getUpdates`) {
          const body = await readRequestBody(request);
          const offset = Number(body.offset ?? 0);
          send(200, { ok: true, result: telegramUpdates.filter((update) => update.update_id >= offset) });
          return;
        }
        if (url.pathname === `/bot${telegramBotToken}/answerCallbackQuery`) {
          send(200, { ok: true, result: true });
          return;
        }
        if (url.pathname.endsWith("/getStarTransactions")) {
          const body =
            request.method === "POST" ? await readRequestBody(request) : {};
          telegramStarTransactionCalls += 1;
          telegramStarTransactionsInFlight += 1;
          try {
            const delayMs = telegramStarTransactionDelaysMs.shift() ?? 0;
            if (
              delayMs > 0 &&
              !(await waitBeforeActing(request, delayMs))
            ) {
              return;
            }
            const offset = Number(body.offset ?? 0) || 0;
            const limit = Number(body.limit ?? 100) || 100;
            send(200, {
              ok: true,
              result: {
                transactions: telegramStarTransactions.slice(
                  offset,
                  offset + limit,
                ),
              },
            });
          } finally {
            telegramStarTransactionsInFlight -= 1;
          }
          return;
        }
        if (url.pathname.endsWith("/refundStarPayment")) {
          const body = request.method === "POST" ? await readRequestBody(request) : {};
          telegramInFlight += 1;
          try {
            if (!(await waitBeforeActing(request, telegramSendDelayMs))) return;
            const action = nextTelegramAction();
            if (action === "rate_limit") {
              send(429, {
                ok: false,
                error_code: 429,
                description: "Too Many Requests",
                parameters: { retry_after: telegramRetryAfter },
              });
              return;
            }
            if (action === "server_error") {
              send(500, {
                ok: false,
                error_code: 500,
                description: "Internal Server Error",
              });
              return;
            }
            if (action === "confirmed_failure") {
              send(400, {
                ok: false,
                error_code: 400,
                description: "Bad Request",
              });
              return;
            }
            const userId = String(body.user_id ?? url.searchParams.get("user_id") ?? "");
            const telegramPaymentChargeId = String(
              body.telegram_payment_charge_id ??
                url.searchParams.get("telegram_payment_charge_id") ??
                "",
            );
            telegramRefunds.push({ userId, telegramPaymentChargeId });
            if (action === "drop_after_act") {
              request.socket.destroy();
              return;
            }
            send(200, { ok: true, result: true });
          } finally {
            telegramInFlight -= 1;
          }
          return;
        }
        if (url.pathname === "/__control/wallet") {
          if (request.method === "PUT") {
            const payload = await readRequestBody(request);
            writeFileSync(
              walletStateFile,
              JSON.stringify({
                codes: payload.codes ?? {},
                calls: [],
                idempotent: {},
                grants: 0,
              }),
            );
            send(200, { ok: true });
            return;
          }
          if (request.method === "GET") {
            send(200, JSON.parse(readFileSync(walletStateFile, "utf8")));
            return;
          }
        }
        if (url.pathname === "/__control/restart-server" && request.method === "POST") {
          if (!restartDjango) {
            send(503, { ok: false });
            return;
          }
          await restartDjango(url.searchParams.get("wallet") ?? "test");
          send(200, { ok: true });
          return;
        }
        if (url.pathname === `/bot${telegramBotToken}/getMe`) {
          send(200, {
            ok: true,
            result: {
              id: telegramBotId,
              is_bot: true,
              first_name: "Open Science",
              username: telegramBotUsername,
            },
          });
          return;
        }
        if (url.pathname.endsWith("/getWebhookInfo")) {
          send(200, {
            ok: true,
            result: { url: telegramWebhookUrl, pending_update_count: 0 },
          });
          return;
        }
        if (url.pathname.endsWith("/getChatMember")) {
          const body = request.method === "POST" ? await readRequestBody(request) : {};
          const userId = String(body.user_id ?? url.searchParams.get("user_id") ?? "");
          const chatId = String(body.chat_id ?? url.searchParams.get("chat_id") ?? "");
          telegramCalls.push({ chatId, userId });
          const membership = telegramMemberships.get(userId) ?? { status: "member" };
          if (membership.mode === "timeout") {
            send(504, { ok: false, error_code: 504, description: "Gateway Timeout" });
            return;
          }
          send(200, {
            ok: true,
            result: {
              status: membership.status,
              ...(membership.is_member === undefined ? {} : { is_member: membership.is_member }),
              user: { id: Number(userId), is_bot: false, first_name: "Customer" },
            },
          });
          return;
        }
        send(404, { ok: false, error_code: 404, description: "not found" });
      } catch (error) {
        send(500, { ok: false, error_code: 500, description: String(error) });
      }
    });
    await new Promise<void>((resolve, reject) => {
      telegramServer!.once("error", reject);
      telegramServer!.listen(Number(new URL(telegramApiBaseUrl).port), "127.0.0.1", () => resolve());
    });

    const serverBaseUrl = `http://127.0.0.1:${await freePort()}`;
    const secretKey = randomBytes(32).toString("hex");
    const env = {
      ...process.env,
      DEBUG: "False",
      ALLOWED_HOSTS: "127.0.0.1",
      SECRET_KEY: secretKey,
      BOT_API_TOKEN: botApiToken,
      TELEGRAM_BOT_TOKEN: telegramBotToken,
      TELEGRAM_BOT_USERNAME: telegramBotUsername,
      TELEGRAM_API_BASE_URL: telegramApiBaseUrl,
      PRIVATE_DOCUMENT_ROOT: privateDocumentRoot,
      PUBLIC_CHANNEL_ID: publicChannelId,
      PUBLIC_CHANNEL_JOIN_URL: publicChannelJoinUrl,
      STAFF_CHANNEL_ID: staffChannelId,
      PRIVATE_CHANNEL_ID: staffChannelId,
      DB_NAME: database.name,
      DB_USER: database.user,
      DB_PASSWORD: database.password,
      DB_HOST: database.host,
      DB_PORT: String(database.port),
      OPENSCIENCE_CLOCK_FILE: clockFile,
      WALLET_REDEMPTION_ACTION:
        "tests.harness.wallet_adapter.TestRedemptionAdapter",
      WALLET_ADAPTER_STATE_FILE: walletStateFile,
      PYTHONUNBUFFERED: "1",
    };

    const migrate = spawnSync(python, ["manage.py", "migrate", "--noinput"], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    if (migrate.status !== 0) {
      throw new Error(`Django migrate failed:\n${migrate.stdout}\n${migrate.stderr}`);
    }

    const seed = spawnSync(python, ["manage.py", "seed_catalog"], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    if (seed.status !== 0) {
      throw new Error(`Django catalog seed failed:\n${seed.stdout}\n${seed.stderr}`);
    }

    const startDjango = async () => {
      const logFd = openSync(logFile, "a");
      server = spawn(
        python,
        ["manage.py", "runserver", new URL(serverBaseUrl).host, "--noreload"],
        { cwd: root, env, stdio: ["ignore", logFd, logFd] },
      );
      closeSync(logFd);
      await waitForServer(serverBaseUrl, server, logFile);
    };
    restartDjango = async (walletMode) => {
      await stopServer(server);
      server = undefined;
      env.WALLET_REDEMPTION_ACTION =
        walletMode === "unconfigured"
          ? ""
          : walletMode === "production"
            ? "wallet.redemption.ProductionRedemptionAction"
            : "tests.harness.wallet_adapter.TestRedemptionAdapter";
      await startDjango();
    };
    await startDjango();

    const dashboardBaseUrl = `https://127.0.0.1:${await freePort()}`;
    const dashboardPort = Number(new URL(dashboardBaseUrl).port);
    dashboardServer = createHttpsServer(
      {
        key: readFileSync(new URL("./localhost.key", import.meta.url)),
        cert: readFileSync(new URL("./localhost.crt", import.meta.url)),
      },
      (request, response) =>
        proxyDashboardRequest(request, response, serverBaseUrl, dashboardBaseUrl),
    );
    await new Promise<void>((resolve, reject) => {
      dashboardServer!.once("error", reject);
      dashboardServer!.listen(dashboardPort, "127.0.0.1", () => resolve());
    });

    const state: HarnessState = {
      baseUrl: serverBaseUrl,
      dashboardUrl: dashboardBaseUrl,
      botApiToken,
      telegramBotToken,
      telegramBotId,
      telegramBotUsername,
      telegramApiBaseUrl,
      secretKey,
      publicChannelId,
      publicChannelJoinUrl,
      staffChannelId,
      privateDocumentRoot,
      database,
      logFile,
      clockFile,
    };
    writeFileSync(harnessStatePath(), JSON.stringify(state, null, 2));

    return teardown;
  } catch (error) {
    await teardown();
    throw error;
  }
}
