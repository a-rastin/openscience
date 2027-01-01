import { expect, test } from "vitest";
import { recoveredInvoice, recoveryCommandWithEnv, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("A different Telegram bot cannot provide evidence to reconcile or reopen the restored deployment", async () => {
  const actor = "recovery-ticket08-test09";
  const payer = 92120813;
  await recoveryManager(actor);
  await recoveryHistory([recoveredInvoice("wrong-bot-charge", payer, "wrong-bot-invoice", 75)]);
  try {
    const result = await recoveryCommandWithEnv({ TELEGRAM_BOT_USERNAME: "another_valid_bot" },
      "reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(result.code, result.stdout).toBe(1);
    expect(result.stderr).toContain("Telegram Stars history unresolved");
    expect(await recoveryUpdate(payer, { kind: "callback", text: "wallet:top_up:75" }))
      .toMatchObject({ status: 200, data: { invoice: { amount: 75 } } });
    const replay = await recoveryCommandWithEnv({ CELERY_BROKER_URL: "memory://" },
      "replay_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(replay.code).toBe(1);
    expect(replay.stderr).toContain("Complete Stars reconciliation required");
  } finally {
    await recoveryHistory([]);
  }
}, 30_000);
