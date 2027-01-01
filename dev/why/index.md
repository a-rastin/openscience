# Why index

One line per topic file; load only the topics needed.

## 0

## 1

## 2

## 3

## 4

## 5

## 6

## 7

## 8

## 9

## A
- [access.md](access.md): membership gating, payment and refund routing, `/paysupport` reachability, private chat requirement, Customer/Order ownership checks, Order history keyset cursors, Order detail state projection, Tehran Solar Hijri dates, versioned title-edit conflicts and stored reply prompts open through review, Manager Acceptance locking the reviewed version with the frozen Quote deadline and atomic audit, Manager Decline locking the reviewed version with per-source refund portions and atomic audit/work, safe Persian error prompts, Persian navigation, terms/support configuration, denial controls, Referrals routing and first-eligible invitation attribution that rejects cycles under a participating-Customer lock order and keeps the first-Deposit cutoff across refund and restart, plus versioned Customer profile edits that reuse a redacted audit digest for idempotent replay and versioned shop configuration whose Synthetic Data wording version changes only with the wording and whose retries match through the audit correlation key.
- [audit.md](audit.md): immutable Manager audit history redacted at persistence and display, with deny-by-default Unfold handling for audit, financial and lifecycle records while authorized business actions stay on dedicated endpoints.

## B

## C
- [capacity.md](capacity.md): streaming file transfers through one bounded admission gate that checks temporary disk space and in-flight bytes, cleans staged partial files and keeps deployment limits configurable.
- [catalog.md](catalog.md): insert-only catalog seeding that preserves edits, partial uniqueness for Degree-less rate rows, and transactional versioned rate edits with read-only Manager action history.

## D
- [documents.md](documents.md): byte-level upload validation with quarantine outside normal access, verified private storage with deterministic retry keys, retryable storage failures that leave intake unadvanced, independent staff-channel mirrors of exact validated bytes with audited single re-arm retry and availability/version rechecks, delivery archive validation, format completeness, quarantine and row-locked versioned registration with mirror and audit evidence, original-archive-only readiness and settlement binding with atomic required notice and audit, one shared paid-delivery seam for queued release and retrieval with byte-verified sending, Telegram-timestamped delivery evidence and membership-waiting retry, explicit uncertain delivery attempts that block replay or retrieval until an audited controlled resend or checked redelivery while the first confirmed original delivery keeps Revision eligibility, and periodic retention review that never expires access alongside authorized atomic deletion records, retryable verified cleanup of private bytes and channel copies, and restore-time reapplication of deletion records.

## E

## F

## G

## H

## I
- [intake.md](intake.md): persisting discarded intake drafts with their linked Order so quoted obligations and late-answer rejection survive, fail-closed Discount Code redemption with stable draft-bound retry keys, and pricing completeness derived from validated draft answers, private references and consent.

## J

## K

## L

## M

## N

## O
- [outbox.md](outbox.md): transactional obligation commit with unique effect keys, skip-locked due-work leasing, queue-failure lease release, ID-only dispatch, worker-side Telegram delivery, claim-token fencing with outcome-before-completion, eligibility rechecks, uncertain-outcome handling, persisted retry backoff and exhaustion, read-only Manager work visibility, per-portion refund reconciliation, Wallet refund portions restoring original allocations while receipt-linked refunds remain pending, uncertain refund reconciliation against original Telegram charges before retry, versioned notification policies separate from send attempts that keep readiness immutable and preserve prior outcomes, retained notification attempt history with row-locked audited retry reopening the original effect only for failed unleased work, and exact-Deposit totals required to mark refunded.

## P
- [payments.md](payments.md): charge-ID payment evidence deduplication per kind, conflict preservation and empty-identifier handling, atomic single-effect Deposit settlement with preserved funding evidence, permanent first-Deposit invitation cutoff, pending attempts with deduplicated reconciliation cases, read-only Manager views, top-up checkout that funds externally and settles into a receipt-linked unrestricted grant, atomic Final Payment settlement with version-bound release and per-Order Referral Reward links, and externally funded Revision fee settlement that awaits Manager confirmation.

## Q
- [quotes.md](quotes.md): locked selection fixing one immutable Quote with separate Deposit and Final Payment obligations across repricing, restart and Wallet changes.

## R
- [recovery.md](recovery.md): verification before publishing a usable cutoff, off-host deletion intent before the local database commit, and complete Stars history before financial reconciliation and replay.
- [release.md](release.md): verified recovery points before upgrade, image rollback only against compatible schema with pause-and-restore otherwise, and production traffic gated on complete redacted rehearsal evidence.
- [retries.md](retries.md): mutation retry record binding and replay, access rechecks on stored results, and stable bot retry keys.
- [revisions.md](revisions.md): Revision eligibility measured as one Solar Hijri month at Tehran wall time from the first confirmed original delivery, with database-enforced one open Revision and one free claim per Order, versioned amendments that retain prior content, preserve entitlement and payment state, and reject stale or locked changes, and revised readiness and confirmed delivery that close only the matching Revision with delivery evidence without another Final Payment.

## S

## T

## U
- [updates.md](updates.md): durable Telegram update inbox, per-Customer ordering, synchronous pre-checkout bypass, poll-offset gating, and pending retries for temporary 5xx results.

## V

## W
- [wallet.md](wallet.md): Manager Wallet credits compensate outstanding debits on original grants oldest-first before opening a new grant, keeping the original ledger entry and grant reference under Customer and grant locks.

## X

## Y

## Z
