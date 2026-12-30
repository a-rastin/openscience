# Spec-06 / Ticket-05: Settle Final Payment and queue release

[Ticket-05](../tickets/spec-06/ticket-05.md) · [Spec-06](../specs/spec-06.md)

**Status:** implemented

## What changed

- Generalized installment checkout in `payments/services.py` to handle both Deposit and Final Payment, added `start_final_payment` and `FinalPaymentNotReady`, kept fixed Quote obligations for funding, blocked Final Payment unless the Order is `ready_for_final_payment`, issued no invoice for fully covered installments, and routed `pay:final_payment:<order>` with Persian Final Payment copy in `access/views.py`. (`payments/services.py`, `access/views.py`)
- Implemented `_settle_final_payment_locked` to spend allocated credit, record any external receipt, mark the obligation paid and attempt settled, resolve matching uncertainty cases, move the Order to `paid_awaiting_delivery`, record any Referral Reward and commit one `file_release` outbox request keyed by `release:<order.reference>:v<order.version>` in the same transaction. Verified XTR success accepts evidence independently of current membership and only leaves release pending with no file send or Revision period start. (`payments/services.py`)
- Extended `handle_successful_payment` to accept and settle `final_payment` attempts, including after membership lapses, with replay, race and rollback coverage. (`payments/services.py`)
- Added `Reward` links to `PaymentObligation` and `WalletGrant` with migration `0002_reward_links`, plus `record_final_payment_reward` using persisted invitation attribution to grant one 100-Star reward per attributed Order with `source_reference=referral-reward:<order.reference>`, returning no reward for unattributed Orders or existing Order rewards. (`referrals/models.py`, `referrals/services.py`, `referrals/migrations/0002_reward_links.py`)
- Added five spec-06 ticket-05 scenarios with `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec06-ticket05-test01.test.ts` — Final Payment starts only for a ready Order, shows the fixed installment funding breakdown and ignores current catalog repricing.
- `tests/tdd/spec06-ticket05-test02.test.ts` — A fully credit-funded Final Payment settles directly with no invoice and queues one version-bound release request.
- `tests/tdd/spec06-ticket05-test03.test.ts` — A verified XTR Final Payment settles after membership lapses, spends credit and queues one pending release request without sending a file or starting the Revision period.
- `tests/tdd/spec06-ticket05-test04.test.ts` — An attributed Customer earns one 100-Star Referral Reward per settled Order linked to its settlement obligation and the inviter's Wallet grant; unattributed Orders earn none.
- `tests/tdd/spec06-ticket05-test05.test.ts` — Racing and replaying Final Payment settles once with at most one reward and release request, and injected reward or release failures roll back settlement and its other effects for retry.

Targeted new tests passed. Full Vitest suite: `170 passed`, with one unrelated pre-existing failure in `tests/tdd/spec04-ticket09-test05.test.ts` (catalog price mismatch). Full pytest suite: `112 passed`. `makemigrations --check --dry-run` reported no changes. Implementation history includes commits `3bacc8b`, `2f43de0`, `0f645d4`, `5f4bd99`, `661cc97`, `caf3c25`, `c6c050c`, `fac68dd`, `61c6cbb`.

## Files and areas touched

- `payments/services.py`: shared installment checkout, Final Payment readiness and copy, direct credit-funded settlement, Final Payment settlement with release outbox request and Referral Reward, successful-payment handling.
- `access/views.py`: `pay:final_payment:<order>` routing, Final Payment response and `FinalPaymentNotReady` mapping.
- `referrals/models.py`, `referrals/services.py`, `referrals/migrations/0002_reward_links.py`: Reward obligation and grant links, 100-Star Referral Reward recording.
- `tests/tdd/index.md`, `tests/tdd/spec06-ticket05-test01.test.ts` through `tests/tdd/spec06-ticket05-test05.test.ts`: five ticket-05 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/payments.md`, `dev/why/index.md`, `dev/progress-tracker/spec-06-ticket-05.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Spec-09 supplies the Manager readiness action and file delivery worker; the outbox release request remains pending work gated by the fresh access check.
- Spec-08 covers refunds and reversals using the preserved Final Payment receipt and funding evidence.
