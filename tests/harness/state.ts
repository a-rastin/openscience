import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface HarnessState {
  dashboardUrl?: string;
  baseUrl: string;
  botApiToken: string;
  telegramBotToken: string;
  telegramBotId: number;
  telegramBotUsername: string;
  telegramApiBaseUrl: string;
  secretKey: string;
  publicChannelId: string;
  publicChannelJoinUrl: string;
  staffChannelId: string;
  privateDocumentRoot: string;
  database: {
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
  };
  logFile: string;
  clockFile: string;
}

export function harnessStatePath(): string {
  return fileURLToPath(new URL("../.harness-state.json", import.meta.url));
}

export function readHarnessState(): HarnessState {
  return JSON.parse(readFileSync(harnessStatePath(), "utf8"));
}
