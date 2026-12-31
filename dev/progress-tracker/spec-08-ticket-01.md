# Spec-08 / Ticket-01: Review Orders with settled Deposits

[Ticket-01](../tickets/spec-08/ticket-01.md) · [Spec-08](../specs/spec-08.md)

**Status:** implemented

## What changed

- The Manager’s read-only work list shows Orders in `awaiting_review`. Customers see the Persian status «در انتظار بررسی» in their Order history, with membership and ownership checks for Customer requests. (`orders/admin.py`, `access/views.py`)
- The detail shows the current Order title and version, intake answers and instructions, the selected Quote, and the Deposit’s settled Wallet credit and external Stars amounts. (`orders/admin.py`)
- For a thesis without findings or data, the detail shows the accepted Synthetic Data consent wording, version, Customer and acceptance time when recorded. Current source documents are available as authorized attachments while the Order remains in review. Each download writes a redacted Manager audit entry before streaming. The views omit private paths and payment payloads. (`orders/admin.py`)

## Test evidence

Each Vitest scenario first failed because the corresponding behavior was missing. Its implementation then passed against isolated PostgreSQL.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec08-ticket01-test01.test.ts`](../../tests/tdd/spec08-ticket01-test01.test.ts) | Unpaid Orders and checkout approval alone are excluded. Wallet-only, Stars-only and mixed Deposits each appear once after settlement, including after receipt replay. The owner sees the Persian awaiting-review status. Accepted and declined fixtures leave the list. | `25c265e` → `84b18b7` |
| [`spec08-ticket01-test02.test.ts`](../../tests/tdd/spec08-ticket01-test02.test.ts) | Review shows the Customer’s revised title and version, current answers and instructions, and the 850-Star, three-day Rush Quote. The 425-Star Deposit shows 100 Wallet credits and 325 external Stars without exposing payment identifiers. Manager edits are denied, and Customer history and detail enforce membership and ownership. | `b2fd67b` → `61a4438` |
| [`spec08-ticket01-test03.test.ts`](../../tests/tdd/spec08-ticket01-test03.test.ts) | The consent branch shows the accepted evidence, while the findings branch shows the current document. Unauthorized, foreign, superseded and out-of-review downloads fail. An authorized attachment returns the expected bytes and records only the redacted audit details. | `a3d4091` → `ad6c1ec` |

- `npm test -- tests/tdd/spec08-ticket01-test0{1,2,3}.test.ts` passed (3 files, 3 tests).
- `.venv/bin/python -m pytest -q` passed (123 tests).
