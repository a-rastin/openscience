# Bug-02: Timeout can permanently block a customer's checkout

bot/handlers.py — Lines 475–511
payments/services.py — Lines 749–786

Consider the following sequence.
PostgreSQLDjangoBotTelegramPostgreSQLDjangoBotTelegramResponse delayed beyond 9 secondsAttempt remains approvedPre-checkout queryValidate paymentCommit approved_atReject payment


The resulting attempt:
- Cannot be cancelled.
- Cannot expire.
- Blocks other payment purposes.
- Keeps wallet credit reserved.
- Rejects a new pre-checkout query with a different identity.
The PR implements mark_attempt_uncertainty(), but I found no production integration that invokes it for this failure. The test harness invokes it directly.

I reproduced the delayed-response sequence with a simulated committed approval.

## Recommended fix

Implement a durable mechanism that distinguishes confirmed rejection, successful approval delivery and unknown delivery outcomes. Automatically surface unresolved approvals in reconciliation while preserving financial safety.

Add an integration test where PostgreSQL commits approval before the HTTP response times out.
