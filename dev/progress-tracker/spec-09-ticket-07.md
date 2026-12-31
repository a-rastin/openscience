# Spec-09 / Ticket-07: Review retention and delete copies

[Ticket-07](../tickets/spec-09/ticket-07.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Managers can run periodic retention reviews from the dashboard, the `review_retention` command or a forced re-review. Each `RetentionReview` records the period, reviewed time and a snapshot of every retained original and revised version with availability and channel-copy status (`mirrored`, `pending`, `not copied`, `deleted before copy`, `no known copy`, `pending removal`, `unresolved removal` or `removed`), while review never expires or blocks access, even past the free Revision month. (`orders/models.py`, `orders/migrations/0023_retentionreview.py`, `orders/retention.py`, `orders/admin.py`, `orders/templates/admin/orders/retentionreview/retention.html`, `orders/management/commands/review_retention.py`, `openscience/settings.py`)
- Authorized deletion checks Manager permission, locks the document, requires a bounded correlation key and records one `DocumentDeletion` with `available` false, cancellation of queued mirrors and releases, private-byte and known channel-copy cleanup tasks, and a redacted `delete_retained_document` audit entry in one transaction. Repeating with the same key replays the original and fresh keys create no duplicate deletion, audit or cleanup work, while unrelated documents remain downloadable. (`orders/models.py`, `orders/migrations/0024_documentdeletion_and_cleanup.py`, `orders/retention.py`, `orders/admin.py`)
- Deleted documents are rejected by the mirror and release workers even when work is already leased, by Customer retrieval and by controlled resend, and by Manager download. A channel copy confirmed after deletion is recorded as a cleanup task for removal. (`orders/delivery.py`, `outbox/worker.py`, `access/views.py`, `orders/admin.py`)
- Deletion cleanup removes private bytes and calls Telegram `deleteMessage` for each known channel copy. Storage failures, timeouts and rejected removal remain `unresolved` with visible evidence and can be retried through an audited Manager action without claiming unverified success, while completed tasks are not repeated. (`orders/retention.py`, `outbox/telegram.py`, `orders/admin.py`)
- Restore support exports deletion records with channel copies, reapplies them under document locks to block access, cancel stale work and remove restored private bytes before reads or dispatch, and reports recovery issues for missing records, open access, present deleted bytes, active stale work or untracked channel copies while an unrelated retained archive stays retrievable. (`orders/recovery.py`)

## Test evidence

The five PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment; each has a failing-test commit followed by its passing implementation commit. The targeted Django pytest scenario passed (5 tests), the full pytest suite reported 170 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure, and Django found no migration drift.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket07-test01.test.ts`](../../tests/tdd/spec09-ticket07-test01.test.ts) | Repeated retention reviews keep retained original and revised versions accessible past the free Revision month and show channel copy status to Managers. | `a681ce8` → `7df69c2` |
| [`spec09-ticket07-test02.test.ts`](../../tests/tdd/spec09-ticket07-test02.test.ts) | Authorized deletion records the deletion, denies access, cancels queued mirrors and sends, and writes a redacted audit atomically while unrelated documents stay accessible and repeats are idempotent. | `803aa83` → `2df2da0` |
| [`spec09-ticket07-test03.test.ts`](../../tests/tdd/spec09-ticket07-test03.test.ts) | Deletion blocks leased release and queued mirror workers, denies retrieval, resend and download without sending bytes, and tracks an in-flight channel copy for removal. | `e163c93` → `2df2da0`, `1b7a186` |
| [`spec09-ticket07-test04.test.ts`](../../tests/tdd/spec09-ticket07-test04.test.ts) | Deletion removes private bytes and requests channel copy removal while storage failure, Telegram timeout and denied removal stay unresolved and retryable without claimed success. | `5467e4c` → `2df2da0`, `13179cf` |
| [`spec09-ticket07-test05.test.ts`](../../tests/tdd/spec09-ticket07-test05.test.ts) | Restored pre-deletion bytes and stale jobs stay blocked after reapplying deletion records and recovery checks clear, while an unrelated retained archive remains retrievable. | `f9bc3fe`, `04b3f8e` → `2cce786` |
| [`spec09-ticket07-test06.py`](../../tests/tdd/spec09-ticket07-test06.py) | The Django seam verifies retention review and Manager page access, authorized atomic deletion and redacted audit, unresolved cleanup retry, deletion races, in-flight channel copy tracking and restore reapply with recovery checks. | `75d96f7` → `7df69c2`, `2df2da0`, `1b7a186`, `13179cf`, `2cce786` |

- `python -m pytest -q tests/tdd/spec09-ticket07-test06.py` passed (5 tests).
- `python -m pytest -q` reported 170 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npx vitest run tests/tdd/spec09-ticket07-test01.test.ts` through `test05.test.ts` could not run because Docker is unavailable in this environment.
