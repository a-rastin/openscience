# Ticket-01: Record Wallet credit and show balances

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Record Customer credit through the Wallet module and connect the existing Persian Wallet view to its balance. Follow the [persistent data model](../../system-design.md#12-persistent-data-model). Keep the ledger authoritative and expose no direct history edits, withdrawals or transfers.

## Files that change

- Wallet grant, ledger and allocation records, migrations and balance interface
- Private bot interface, Persian Wallet view and scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario opening an empty Wallet through private HTTP against isolated PostgreSQL. Implement and verify one behavior at a time.

- [ ] A new Customer sees zero available and zero allocated in Persian. Explain that credit is usable only at Open Science and cannot be withdrawn.
- [ ] Record a 100-Star grant through Wallet. Persist its Customer, source reference, offering scope, creation time and signed whole-Star ledger entry. Replaying the same source creates no extra credit.
- [ ] Reject fractional, zero and negative grants without writing partial records. Preserve historical entries when the balance changes.
- [ ] With 100 credited and 40 allocated but unspent in a fixture, show 60 available and 40 allocated. Reload after a restart and observe the same amounts.
- [ ] Derive the Customer from the verified sender and check membership on each view. A second Customer cannot read the first Customer’s balance.
