# Spec-08 / Ticket-02: Edit thesis proposal titles through review

[Ticket-02](../tickets/spec-08/ticket-02.md) · [Spec-08](../specs/spec-08.md)

**Status:** implemented

## What changed

- Thesis proposal titles are editable during intake, after selection, while awaiting the Deposit and while awaiting review. Order shows the edit action only while editable, and a discarded intake draft locks title edits. (`orders/services.py`, `access/views.py`)
- A title edit locks the owned Order, validates a nonblank title of at most 255 characters, requires the current version and increments it, updates the linked `IntakeAnswer`, and commits the Persian notification in the same transaction. Locked states and other offerings return 409 `title_locked`; stale versions return 409 `order_version_conflict` with the latest title and version. Retry keys replay the stored result once and reject changed input with 409 `retry_key_conflict`, while the chosen Rush Quote, obligations, attempt and receipt stay unchanged. (`orders/services.py`, `access/views.py`)
- Editing without a supplied title opens a Persian title prompt stored on `TitleEditPrompt` for the Customer, returns the current intake step after the reply, and otherwise returns Order detail. The new model ships in migration `0016_titleeditprompt`. (`orders/models.py`, `orders/migrations/0016_titleeditprompt.py`, `orders/services.py`, `access/views.py`)

## Test evidence

Each Vitest scenario first failed because the corresponding behavior was missing. Its implementation then passed against isolated PostgreSQL. The aiogram scenario verifies the Persian edit prompt and return to the current intake step through the bot handlers.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec08-ticket02-test01.test.ts`](../../tests/tdd/spec08-ticket02-test01.test.ts) | Editing during intake updates the title and its intake answer, survives a server restart with earlier answers and the current step, and remains available at Price Offer presentation. | `a3555be` → `b80220b` |
| [`spec08-ticket02-test02.test.ts`](../../tests/tdd/spec08-ticket02-test02.test.ts) | Edits while awaiting the Deposit and while awaiting review update the Customer and Manager views and version, while the 850-Star three-day Rush Quote, 425-Star installments and 100 Wallet credit plus 325 Stars funding stay intact. | `d4b3ebe` → `b80220b` |
| [`spec08-ticket02-test03.test.ts`](../../tests/tdd/spec08-ticket02-test03.test.ts) | Departed members, foreign Customers, blank or overlong titles, other offerings, accepted or declined Orders and discarded drafts are rejected without changing any answer; a valid owner edit updates both the Order and its intake answer. | `2cb35ae` → `c89cdaf` |
| [`spec08-ticket02-test04.test.ts`](../../tests/tdd/spec08-ticket02-test04.test.ts) | Racing edits from one version commit one change and return the latest title and version to the loser. Replaying the winning retry key returns the same result without advancing the version again, and changed input is rejected. | `7e4ea3e` → `b80220b` |
| [`spec08-ticket02-test05.py`](../../tests/tdd/spec08-ticket02-test05.py) | The aiogram conversation shows a Persian title prompt and, after a text reply, returns the active intake at its current step with the new title stored and prior answers intact. | `66fddff` → `1f5161a` |
| [`spec08-ticket02-test06.test.ts`](../../tests/tdd/spec08-ticket02-test06.test.ts) | The private HTTP prompt reuses the stored retry result, rejects changed input, returns to the active intake step, rejects stale prompt callbacks, and returns Order detail after review edits. | `e49af14` → `a656a11` |

- `npm test -- tests/tdd/spec08-ticket02-test0{1,2,3,4,6}.test.ts` passed (5 files, 5 tests).
- The aiogram scenario in `tests/tdd/spec08-ticket02-test05.py` passed. The full pytest suite passed except the pre-existing Windows-only failure in `tests/tdd/spec04-ticket08-test05.py` caused by default cp1252 write encoding in the test wallet adapter.
