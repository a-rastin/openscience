# Spec-06 / Ticket-04: Top up the Wallet with Telegram Stars

[Ticket-04](../tickets/spec-06/ticket-04.md) · [Spec-06](../specs/spec-06.md)

**Status:** implemented

## What changed

- Added `WalletTopUpPrompt` with migration `0007_wallettopupprompt` and a `wallet:top_up` button in the Persian Wallet view. (`wallet/models.py`, `wallet/migrations/0007_wallettopupprompt.py`, `wallet/services.py`)
- Added `parse_top_up_amount`, `begin_wallet_top_up`, prompt helpers, `start_top_up` and the Persian top-up checkout view. Top-up rejects empty, zero, negative and fractional amounts, always shows zero applied credit and the full external Stars amount, enforces one active attempt per Customer, resumes the same active top-up with its original amount and payload, and shares the existing checkout and reconciliation flow. (`payments/services.py`)
- Routed `wallet:top_up`, `wallet:top_up:<amount>`, `pay:top_up:<amount>` and prompt text input through `access/views.py`, with the Persian invalid-amount message in `bot/handlers.py`. (`access/views.py`, `bot/handlers.py`)
- Top-up attempts cancel and expire through the shared lifecycle without calling installment credit release. Verified success records a `top_up` receipt with no obligation and creates one unrestricted Wallet grant with `source_reference=top-up-receipt:<receipt_id>` in the same transaction, settles the attempt and resolves matching uncertainty cases. Replays with another update ID or retry key, including after membership lapses, add no receipt or grant; top-up creates no Order settlement, invitation cutoff or Referral Reward, and conflicting receipts become reconciliation cases without extra credit. (`payments/services.py`)
- Added four spec-06 ticket-04 scenarios with `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec06-ticket04-test01.test.ts` — Wallet top-up rejects invalid amounts and shows 100 Stars total with zero applied credit and a 100 XTR invoice even when Wallet credit is available.
- `tests/tdd/spec06-ticket04-test02.test.ts` — Racing a top-up and a Deposit for the same Customer lets only one active attempt proceed, reopening the same top-up resumes its amount and payload, and cancellation uses the shared lifecycle.
- `tests/tdd/spec06-ticket04-test03.test.ts` — Approval leaves the balance unchanged and verified success records one receipt and one unrestricted receipt-linked grant atomically, replaying once across restart and membership lapses with rollback-safe settlement.
- `tests/tdd/spec06-ticket04-test04.test.ts` — Top-up creates no Order settlement, invitation cutoff or Referral Reward, and conflicting receipts enter reconciliation without extra credit or duplicate cases on replay.

Targeted new tests passed. Full Vitest suite: `166 passed (166 files)`, `169 passed` tests. Full pytest suite: `112 passed`. `makemigrations --check --dry-run` reported no changes. Implementation history includes commits `4ed4f68`, `863f9b9`, `d32a637`, `065dc01`, `2f549f6`, `f7dd0d6`, `77654b7`.

## Files and areas touched

- `payments/services.py`: amount parsing, prompt helpers, top-up start/checkout, shared cancellation and expiry without credit release, obligation-less receipt settlement, receipt-linked unrestricted grant, replay and conflict handling.
- `access/views.py`, `bot/handlers.py`: Persian top-up route, prompt input and invalid-amount handling.
- `wallet/models.py`, `wallet/migrations/0007_wallettopupprompt.py`, `wallet/services.py`: top-up prompt model and Wallet view action.
- `tests/tdd/index.md`, `tests/tdd/spec06-ticket04-test01.test.ts` through `tests/tdd/spec06-ticket04-test04.test.ts`: four ticket-04 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/payments.md`, `dev/why/index.md`, `dev/progress-tracker/spec-06-ticket-04.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Final Payment and Revision fee checkout and settlement reuse this shared attempt, receipt and reconciliation flow with their own consequences.
- Source-matched refunds use the preserved top-up receipt and receipt-linked grant source for reversal in later specs.
