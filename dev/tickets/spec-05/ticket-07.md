# Ticket-07: Spend and reverse Wallet credit

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Post frozen allocations as part of [Payments settlement](../../specs/spec-06.md). Support [source-matched refunds](../../specs/spec-08.md) through compensating entries. Test through Wallet with a caller-controlled transaction. External refunds and Order transitions belong to their owning modules.

## Files that change

- Wallet spend and reversal actions, original allocation references and uniqueness constraints
- Settlement, reversal and balance scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario checking the private Wallet balance after settlement against isolated PostgreSQL. Implement and verify one behavior at a time.

- [ ] Approval alone posts no spend. Settle a 120-Star reservation split across grants of 80 and 100. Record spends of −80 and −40 against the original allocations. Show 60 available and zero allocated.
- [ ] Support both partially and fully credit-funded installments. A rollback of the enclosing settlement leaves the original reservations intact and no spend committed.
- [ ] Replay settlement with a different retry key and observe one spend per allocation. Use a released allocation fixture to reject spending released credit or reversing an unspent allocation.
- [ ] After the Discount Code deadline, reverse the spent amounts with +80 and +40 linked to their original grants. Preserve the original entries. Replaying reversal restores nothing extra.
- [ ] Verify 180 available after reversal. A proposal can use only the 100 unrestricted credits. The restored 80 remain eligible for thesis writing and the original Quote and installment amounts stay fixed.
