# Spec-07 / Ticket-03: Protect invitation attribution under concurrency

[Ticket-03](../tickets/spec-07/ticket-03.md) · [Spec-07](../specs/spec-07.md)

**Status:** implemented

## What changed

- `attribute_invitation` locks only the participating inviter and invited Customer rows in ascending primary-key order after resolving the invitation token, instead of locking every Customer row, so reciprocal cycles, competing inviters and first Deposit settlement serialize without blocking unrelated Customers. (`referrals/services.py`)
- First Deposit settlement continues to lock the invited Customer through `close_invitation_eligibility`, preserving the first settlement cutoff on the Customer independently of payment or fulfillment state after a completed refund and server restart. (`referrals/services.py`)
- Added five spec-07 ticket-03 scenarios and `tests/tdd/index.md` entries covering reciprocal and three-Customer cycle races, competing inviters with replay, external and fully Wallet-funded invitation-versus-first-Deposit races, and cutoff preservation after a completed refund fixture and server restart. (`tests/tdd/`, `referrals/services.py`)

## Test evidence

- `tests/tdd/spec07-ticket03-test01.test.ts` — Concurrent reciprocal invitations serialize on the pair without waiting for unrelated Customers and never form a cycle; with A already linked to B as B's inviter, racing B inviting C against C inviting A never forms a three-Customer cycle.
- `tests/tdd/spec07-ticket03-test02.test.ts` — Two eligible inviters racing for one Customer before any Deposit leave one winner with one invited Customer; replaying both requests preserves the winner and attribution time.
- `tests/tdd/spec07-ticket03-test03.test.ts` — Racing both invitations against an external first Deposit settles once and keeps only the winning outcome under both orderings.
- `tests/tdd/spec07-ticket03-test04.test.ts` — Racing both invitations against a fully Wallet-funded first Deposit settles once and keeps only the winning outcome under both orderings.
- `tests/tdd/spec07-ticket03-test05.test.ts` — Refunding the first Deposit keeps the original cutoff: a previously unattributed Customer remains ineligible and an existing attribution remains unchanged after restart.

All five ticket-03 Vitest scenarios passed against PostgreSQL (5/5), and `tests/tdd/spec06-ticket02-test05.test.ts` passed after the lock scope change. The full pytest run reported `121 passed` with the known pre-existing unrelated failure in `tests/tdd/spec04-ticket08-test05.py`, and `makemigrations --check` found no changes. Implementation history includes commits `1f594d5`, `bdd5773`, `7ac4455`, `cb352c0`, `decc022`, `a690db4`.

## Files and areas touched

- `referrals/services.py`: participant-scoped Customer locks for invitation attribution.
- `tests/tdd/index.md`, `tests/tdd/spec07-ticket03-test01.test.ts` through `tests/tdd/spec07-ticket03-test05.test.ts`: five ticket-03 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/access.md`, `dev/why/index.md`, `dev/progress-tracker/spec-07-ticket-03.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Spec-07 Ticket-04 verifies Referral Rewards across repeat Orders, replays and non-qualifying events.
