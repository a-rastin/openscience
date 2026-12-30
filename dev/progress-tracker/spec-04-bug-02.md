# Spec-04 / Bug-02 — Intake could finish without a Price Offer

[Review report](../code-review/spec-04/bug-02.md) · [Ticket 09](../tickets/spec-04/ticket-09.md) · [Spec 04](../specs/spec-04.md)

**Status** Fixed.

## What changed

- Intake completion and pricing share validation of the required answers and evidence for the selected offering. If validation fails on the final answer, the draft stays active at the first invalid or missing step. An eligible draft completes with a Price Offer in the same transaction.
- Resuming an affected completed draft without a Price Offer reopens it at the first invalid or missing step and clears the Order's intake completion flag. If the Customer already has an active draft, the existing draft is returned through the intake-in-progress response.
- After the Customer supplies replacement evidence, intake moves past previously answered steps and presents a Price Offer once validation passes.

## Test evidence

- [Ticket 09 scenario 07](../../tests/tdd/spec04-ticket09-test07.test.ts) reproduced false completion on the final answer and an HTTP 503 on resume in the baseline implementation. Both cases passed after the fix and verified that pricing waits for a replacement document.
- The combined Spec 03 and Spec 04 runs passed 57 Vitest tests and 35 pytest tests. The separate Spec 04 pytest run passed 10 tests.

## Commit history

- `09e6333` reproduces intake completion with an unavailable required document.
- `81fe63a` validates evidence before completion and adds recovery on resume.
