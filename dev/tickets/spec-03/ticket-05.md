# Ticket-05: Fix the Quote and create both payment obligations atomically

[Spec-03 · Catalog, Price Offers and fixed Quotes](../../specs/spec-03.md)

## What to build

Complete the current selection path in the same locked transaction as the four-value comparison. Quotes fixes the selected terms, Payments records the two obligations and Orders ends intake. Leave collection to [Spec-06](../../specs/spec-06.md) and the delivery clock to [Manager Acceptance](../../specs/spec-08.md).

## Files that change

- Quotes, Orders and Payments modules, migrations and uniqueness constraints
- Private selection result, Persian confirmation and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Run races against PostgreSQL and supplement with Django rollback and constraint tests.

- [ ] Select Rush for a master’s thesis proposal. The Persian confirmation and persisted Quote agree on Rush, 850 Stars and three days. The Order awaits Deposit, with separate unpaid Deposit and Final Payment obligations of 425 Stars each. No checkout or delivery clock starts.
- [ ] Select standard from a replacement Price Offer at 801 Stars. Preserve the displayed standard duration and record a 401-Star Deposit and 400-Star Final Payment. An unrelated rate edit cannot invalidate unchanged terms.
- [ ] Reprice before payment and reopen the Order after restart. The Quote and both obligation amounts remain unchanged. Wallet credit cannot rewrite the fixed amounts. The quoted Order cannot be discarded as an intake draft.
- [ ] Force the second obligation write to fail. The Order remains selectable with no Quote or partial obligation. A subsequent successful selection commits all records together.
- [ ] An identical retry returns the original result. Reusing its key for the other choice fails. Distinct keys cannot bypass database uniqueness of one Quote per Order and one obligation of each kind per Quote.
- [ ] Race both buttons and a Manager edit. If the edit changes terms before selection, require a fresh choice and commit no Quote. If selection wins, commit exactly one displayed option and its matching pair of obligations. No outcome mixes old and new terms.
