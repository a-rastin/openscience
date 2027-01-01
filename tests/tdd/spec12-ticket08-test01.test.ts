import { expect, test } from "vitest";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("A post-backup charge without a restored attempt blocks the affected Customer's checkout", async () => {
  const actor = "recovery-ticket08-test01";
  const payer = 92120801;
  await recoveryManager(actor);
  await recoveryHistory([recoveredInvoice("lost-invoice-charge", payer, "lost-invoice", 75)]);
  try {
    const result = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(result.code, result.stderr).toBe(0);
    expect(await recoveryUpdate(payer, { kind: "callback", text: "wallet:top_up:75" }))
      .toMatchObject({ status: 409, data: { reason: "payment_recovery_pending" } });
    expect(await recoveryUpdate(payer + 1, { kind: "callback", text: "wallet:top_up:75" }))
      .toMatchObject({ status: 200, data: { invoice: { currency: "XTR" } } });
  } finally {
    await recoveryHistory([]);
  }
}, 30_000);
