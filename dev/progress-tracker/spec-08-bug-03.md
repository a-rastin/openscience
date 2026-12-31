# Spec-08 / Bug-03: Concurrent reconciliation workers can invalidate active refund claims

[Bug-03](../code-review/spec-08/bug-03.md) · [Spec-08](../specs/spec-08.md)

**Status:** fixed

## What changed

- `record_refund_evidence()` locked the work and portion rows but did not verify that the work was still `uncertain` or that the portion was still open before applying evidence. A worker holding stale evidence could therefore overwrite a newer `in_flight` claim and clear its token. Claim-token-less writes now leave non-`uncertain` work untouched, and `unsuccessful` evidence is applied only when the portion is still `uncertain` or `in_flight`, so stale reconciliation results cannot overwrite an active claim or completed portion. (`outbox/refunds.py`)
- Added a pytest regression that records stale unsuccessful evidence while a refund call is in progress and verifies the in-flight claim completes with the succeeded evidence. (`tests/tdd/spec08-bug03-test01.py`)
- Added a PostgreSQL concurrency Vitest scenario with two reconciliation workers and a delayed Telegram `getStarTransactions` response, plus harness controls for per-call Star transaction delays and in-flight call tracking, verifying that stale evidence leaves the active claim and final completion intact. (`tests/tdd/spec08-bug03-test02.test.ts`, `tests/harness/global-setup.ts`, `tests/tdd/index.md`)

## Test evidence

- `tests/tdd/spec08-bug03-test01.py` — Stale unsuccessful refund evidence recorded during an active refund call cannot overwrite the `in_flight` portion or clear the claim; the work completes once with succeeded evidence.
- `tests/tdd/spec08-bug03-test02.test.ts` — A worker with a delayed Star transaction response and a second worker submitting stale unsuccessful evidence leave the active claim intact, with one completed work row and portion.

Targeted pytest run: `10 passed`. Full pytest suite: `143 passed, 1 failed` with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. The PostgreSQL Vitest scenario could not be run locally because Docker is unavailable. Implementation history includes failing-test commit `4761313` and passing-fix commit `13bb786`.

## Files and areas touched

- `outbox/refunds.py`: fence evidence writes on expected work status, claim token and portion state.
- `tests/tdd/spec08-bug03-test01.py`, `tests/tdd/spec08-bug03-test02.test.ts`: stale-evidence and concurrent reconciliation regressions.
- `tests/harness/global-setup.ts`: delayed Star transaction responses and in-flight request tracking.
- `tests/tdd/index.md`: scenario index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-08-bug-03.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
