# Spec 05 / Bug 01 — Wallet redemption could overwrite an intake answer

[Review report](../code-review/spec-05/bug-01.md) · [Ticket 04](../tickets/spec-05/ticket-04.md) · [Spec 05](../specs/spec-05.md)

**Status** Fixed.

## What changed

- An active research proposal intake could consume the text entered at a Wallet redemption prompt and save the Discount Code as the proposal title. The prompt now receives plain text even during active intake, and Wallet redemption retries still go to the Wallet after the prompt closes.
- Intake answer retries remain bound to intake. The Customer can resume the existing draft and enter the proposal title at the same step after redemption.

## Test evidence

- The [focused Vitest regression](../../tests/tdd/spec05-ticket04-test07.test.ts) failed before the fix because the draft advanced past the title step. It passed after the fix and confirmed an 80-Star Wallet credit, an identical response on retry, and preservation of the draft version and saved university answer. Submitting the actual proposal title then advanced the draft to the study type step.

## Commit history

- `171f125` adds the failing regression.
- `f75ac33` routes Wallet redemption and its retries before new intake answers.
