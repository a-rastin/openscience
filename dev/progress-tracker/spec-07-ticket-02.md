# Spec-07 / Ticket-02: Enforce first eligible invitation attribution

[Ticket-02](../tickets/spec-07/ticket-02.md) · [Spec-07](../specs/spec-07.md)

**Status:** implemented

## What changed

- `attribute_invitation` rejects self-links, reciprocal links and transitive invitation cycles by walking existing `Invitation` edges from the invited Customer before creating an attribution, preserving every previously accepted invitation and leaving the Customer eligible for a later valid link. (`referrals/services.py`)
- `attribute_invitation` locks Customer rows in ascending primary-key order inside its transaction before checking the first-Deposit cutoff, token and cycle, serializing concurrent attribution across graph changes so racing reciprocal links cannot both commit. (`referrals/services.py`)
- Added six spec-07 ticket-02 scenarios and `tests/tdd/index.md` entries covering cycle rejection, serialized reciprocal races, first-inviter attribution without Wallet credit, invalid entry eligibility, original-inviter preservation and open attribution until first Deposit settlement. (`tests/tdd/`, `referrals/services.py`)

## Test evidence

- `tests/tdd/spec07-ticket02-test01.test.ts` — Reciprocal and transitive invitation cycles are rejected while previously accepted invitations and counts remain unchanged.
- `tests/tdd/spec07-ticket02-test02.test.ts` — Concurrent reciprocal invitation requests serialize so no cycle is created and at most one direction per pair is accepted.
- `tests/tdd/spec07-ticket02-test03.test.ts` — Opening a valid link attributes the inviter to the signed-in Customer with a UTC attribution time, increments the inviter count by one and grants no Wallet credit.
- `tests/tdd/spec07-ticket02-test04.test.ts` — Failed access checks, unknown tokens and self-links create no attribution and leave the Customer eligible for a later valid link.
- `tests/tdd/spec07-ticket02-test05.test.ts` — Replaying the original link or opening a replacement link preserves the original inviter, attribution time and all counts.
- `tests/tdd/spec07-ticket02-test06.test.ts` — Checkout and pre-checkout approval leave attribution open; after the first Deposit settles on any Order a first invitation is rejected even when the Customer starts another Order.

Vitest could not run in this environment because `.venv` and Docker are unavailable. The full Python pytest run reported `121 passed` with 1 pre-existing unrelated failure in `tests/tdd/spec04-ticket08-test05.py`. Implementation history includes commits `431adbd`, `4e8538b`, `f963372`, `0690bca`, `b4b724e`, `e990dc4`, `476c818`, `d888e77`.

## Files and areas touched

- `referrals/services.py`: cycle rejection and deterministic Customer-row locking for invitation attribution.
- `tests/tdd/index.md`, `tests/tdd/spec07-ticket02-test01.test.ts` through `tests/tdd/spec07-ticket02-test06.test.ts`: six ticket-02 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/access.md`, `dev/why/index.md`, `dev/progress-tracker/spec-07-ticket-02.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Spec-07 Ticket-03 serializes invitation attribution with first Deposit settlement and preserves the cutoff across refund and restart.
- Spec-07 Ticket-04 verifies Referral Rewards across repeat Orders, replays and non-qualifying events.
