# Spec-07 / Ticket-04: Guarantee Referral Rewards across repeat Orders

[Ticket-04](../tickets/spec-07/ticket-04.md) · [Spec-07](../specs/spec-07.md)

**Status:** implemented

## What changed

- Added four spec-07 ticket-04 scenarios and `tests/tdd/index.md` entries verifying Referral Rewards across repeat Orders, reward links, settlement races and replays, reward-write rollback and non-qualifying events. (`tests/tdd/`)
- No production code changes were needed; the reward and attribution behavior was already implemented by prior tickets. (`referrals/services.py`, `payments/services.py`)

## Test evidence

- `tests/tdd/spec07-ticket04-test01.test.ts` — A real personal invitation before Deposits followed by two Final Payments, one fully credit-funded and one with an external Stars remainder, credits the direct inviter 100 Stars each time, links each Order to its settled Final Payment and distinct Wallet grant, and shows one invited Customer, two Referral Rewards, 200 Stars earned and a 200-Star Wallet balance in Persian statistics.
- `tests/tdd/spec07-ticket04-test02.test.ts` — Each rewarded Order links exactly one Referral Reward to its settled Final Payment and a distinct grant in the inviter's Wallet; an unattributed Order earns nothing, and an inviter who was also invited earns nothing from their invitee's Orders while their own inviter earns nothing from those Orders.
- `tests/tdd/spec07-ticket04-test03.test.ts` — Racing duplicate settlement requests and replaying both Final Payment modes with fresh retry keys keeps one reward per Order and unchanged totals; an injected reward-write failure rolls back settlement and Wallet changes together, and a successful retry grants credit once.
- `tests/tdd/spec07-ticket04-test04.test.ts` — Link opening, Deposit settlement, Wallet top-up, paid Revision and file redelivery each add zero Referral Rewards, grants and reward credit while leaving the invitation count, statistics and Wallet unchanged.

All four ticket-04 Vitest scenarios passed together against PostgreSQL (4 files / 4 tests). Integration tests were committed as `7114358`. No production code changes were required, and `tests/tdd/index.md` was updated with the four scenario entries.

## Files and areas touched

- `tests/tdd/index.md`, `tests/tdd/spec07-ticket04-test01.test.ts` through `tests/tdd/spec07-ticket04-test04.test.ts`: four ticket-04 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-07-ticket-04.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- None; ticket-04 is the final spec-07 ticket.
