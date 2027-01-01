import { spawn } from "node:child_process";
import { expect } from "vitest";
import { deploymentEnvironment } from "./backup";
import { createManagerSession } from "./admin";
import { readHarnessState } from "./state";

export const recoveryCutoff = "2027-01-01T00:00:00+00:00";

export async function recoveryManager(actor: string) {
  await createManagerSession(actor);
  const result = await recoveryCommand("shell", "-c", `
from audit.models import ManagerAction
from django.contrib.auth import get_user_model
ManagerAction.objects.create(manager=get_user_model().objects.get(username="${actor}"),
    operation="validate_recovery", target_type="recovery_point", target_id="${recoveryCutoff}",
    correlation_key="${actor}-validation")
`);
  expect(result.code, result.stderr).toBe(0);
}

export function recoveryCommand(...args: string[]) {
  return recoveryCommandWithEnv({}, ...args);
}

export function recoveryCommandWithEnv(environment: NodeJS.ProcessEnv, ...args: string[]) {
  const state = readHarnessState();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(".venv/bin/python", ["manage.py", ...args], {
      env: {
        ...deploymentEnvironment(state.privateDocumentRoot),
        OPENSCIENCE_ENV: "restore",
        TELEGRAM_API_BASE_URL: state.telegramApiBaseUrl,
        PUBLIC_CHANNEL_ID: state.publicChannelId,
        PUBLIC_CHANNEL_JOIN_URL: state.publicChannelJoinUrl,
        STAFF_CHANNEL_ID: state.staffChannelId,
        OPENSCIENCE_CLOCK_FILE: state.clockFile,
        ...environment,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export function recoveryHistory(starTransactions: object[]) {
  return recoveryTelegram({ starTransactions });
}

export async function recoveryTelegram(control: object) {
  const state = readHarnessState();
  const response = await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(control),
  });
  expect(response.ok).toBe(true);
}

export function recoveredInvoice(id: string, payer: number, invoice: string, amount: number) {
  return {
    id, amount, date: 1798765200,
    source: { type: "user", transaction_type: "invoice_payment", user: { id: payer }, invoice_payload: invoice },
  };
}

export async function recoveryUpdate(payer: number, data: object, updateId?: number) {
  const state = readHarnessState();
  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": String(payer),
      ...(updateId === undefined ? {} : { "X-Telegram-Update-Id": String(updateId) }),
    },
    body: JSON.stringify({ chat_type: "private", ...data }),
  });
  return { status: response.status, data: await response.json() };
}
