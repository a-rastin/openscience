# Spec-08 / Ticket-03: Accept reviewed Orders and establish deadlines

[Ticket-03](../tickets/spec-08/ticket-03.md) · [Spec-08](../specs/spec-08.md)

**Status:** implemented

## What changed

- Managers accept Orders awaiting review from the Order admin page. Acceptance requires Manager change permission, locks the Order with `select_for_update()`, rejects non-review states and Orders without a settled Deposit, and returns a 409 with the latest version and title when the reviewed version is stale. A fresh submission for the current version moves the Order to `accepted`, increments its version, stores `accepted_at` and `due_at` in UTC with the fixed Quote duration in 24-hour days, removes it from the review list and clears any pending title-edit prompt. (`orders/services.py`, `orders/admin.py`, `orders/templates/admin/orders/order/accept_order.html`, `orders/templates/admin/orders/order/change_form.html`)
- The Manager review detail and the Customer’s Order detail and history show the delivery deadline in Tehran local time on the Solar Hijri calendar. Title edits after acceptance return 409 `title_locked`, and catalog rate changes before or after acceptance leave the selected duration and deadline unchanged. (`orders/services.py`, `access/views.py`)
- Acceptance commits the Order change and a redacted `accept_order` Manager audit entry in one transaction. An audit write failure rolls back the acceptance and leaves the Order editable in review. An identical retry with the same correlation key returns the original commitment, changed input is rejected, and a fresh key after acceptance is rejected without another audit entry. (`orders/services.py`)

## Test evidence

The four Vitest scenarios and the pytest rollback scenario cover the acceptance criteria against isolated PostgreSQL and a controlled clock. All four ticket scenarios and the existing spec-08 Vitest scenarios passed; the targeted pytest rollback scenario passed.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec08-ticket03-test01.test.ts`](../../tests/tdd/spec08-ticket03-test01.test.ts) | A Manager accepts a reviewed three-day Rush Order 48 hours after Deposit settlement; the stored UTC deadline is exactly 72 hours after acceptance, displays in Tehran Solar Hijri time in Manager review and Customer detail/history, stays unchanged after later catalog edits, closes title editing and writes one redacted audit entry. | `569eb93`, `4cfe7b6` → `6b66fcd`, `ea16b49` |
| [`spec08-ticket03-test02.test.ts`](../../tests/tdd/spec08-ticket03-test02.test.ts) | Acceptance requires a Manager, rejects orders without a settled Deposit, and answers a stale review with the latest version and title for fresh review without creating a commitment. | `fbc6908`, `f0aaecd` → `6b66fcd`, `b9cc601` |
| [`spec08-ticket03-test03.test.ts`](../../tests/tdd/spec08-ticket03-test03.test.ts) | Racing a title edit against acceptance commits one outcome: an edit that wins requires fresh review, while acceptance that wins rejects the edit as locked and records one audit entry. | `b134129` → `6b66fcd` |
| [`spec08-ticket03-test04.test.ts`](../../tests/tdd/spec08-ticket03-test04.test.ts) | Replaying acceptance with the same key returns the original deadline, changed input and a fresh key are rejected, and no second audit entry is created. | `6ed08eb` → `6b66fcd` |
| [`spec08-ticket03-test05.py`](../../tests/tdd/spec08-ticket03-test05.py) | A failing Manager audit write rolls back state, version and deadline, leaving the Order editable in review. | `11cad3f` → `6b66fcd` |

- `npm test -- tests/tdd/spec08-ticket03-test0{1,2,3,4}.test.ts` passed together with the existing spec-08 Vitest scenarios (12 files, 12 tests).
- `python -m pytest -q tests/tdd/spec08-ticket03-test05.py` passed (1 test). The full pytest suite passed except the pre-existing Windows-only failure in `tests/tdd/spec04-ticket08-test05.py` caused by default cp1252 write encoding in the test wallet adapter.
