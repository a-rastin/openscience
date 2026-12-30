# Ticket-03: Issue and manage Discount Codes

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Let a Manager issue and edit a [Discount Code](../../glossary.md) from the dashboard. Store its terms independently so issuance can be verified before redemption exists.

## Files that change

- Discount Code records, offering references and migrations
- Manager promotion views, audit actions and dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario issuing a Discount Code through the dashboard against isolated PostgreSQL. Implement and verify one behavior at a time.

- [ ] Issue a shop-wide code for 100 Stars without a deadline and an 80-Star thesis-writing-only code with a deadline. Reopen each and verify its amount, scope and deadline.
- [ ] Allow multiple selected offerings. Reject unknown offerings, empty selected scopes, duplicate codes and amounts that are not positive whole Stars.
- [ ] Display deadlines in Tehran local time using the Solar Hijri calendar and persist the corresponding UTC instant. Removing an optional deadline survives reload.
- [ ] An authorized edit retains the code identity. Reject a stale edit and show the current terms. Reject unauthorized creation and edits.
- [ ] Commit issuance and edits with the acting Manager, target, time and redacted changes. An audit failure leaves the prior terms intact.
