# Spec-09 / Ticket-02: Mirror documents to the staff channel

[Ticket-02](../tickets/spec-09/ticket-02.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Document registration now commits the `FileReference`, one durable `document_mirror` outbox obligation keyed by the private document reference, and its `DocumentMirror` record in one transaction, so a rolled-back upload leaves no pending mirror and a registered document always has one pending copy queued. (`orders/documents.py`, `orders/models.py`, `orders/migrations/0018_documentmirror.py`, `outbox/services.py`)
- The outbox worker handles `document_mirror` work by rechecking the owning Order, document availability, target and payload versions, stored private path inside the document root, size and checksum before reading bytes. It sends the exact validated bytes through the new multipart Telegram `sendDocument` adapter to the configured staff-only channel (`STAFF_CHANNEL_ID` with `PRIVATE_CHANNEL_ID` fallback), uses only version and purpose in the caption, and records the channel, message ID and sent time against the correct document version when the outcome is accepted. Completed mirrors replay without a second send, distinct documents get distinct effect keys and copies, and mirror work never creates delivery evidence or Revision eligibility. (`outbox/worker.py`, `outbox/telegram.py`, `openscience/settings.py`)
- Unavailable, withdrawn, missing or tampered documents are skipped without outgoing bytes, while transient Telegram failures use the existing outbox retry, backoff and exhaustion behavior. Exhausted or pending mirrors appear in the read-only `DocumentMirrorAdmin` with Order, purpose, version, channel, message ID, status, attempts and failure reason but no private paths, and the permission-checked retry view calls `retry_document_mirror` to reset the same work once and commit a redacted `ManagerAction` audit entry keyed by correlation key. Completed mirrors reject retry and a failed mirror leaves Order fulfillment eligibility unchanged. (`orders/admin.py`, `orders/documents.py`, `orders/templates/admin/orders/documentmirror/retry_mirror.html`)

## Test evidence

Four targeted Django pytest scenarios passed, and the full pytest suite reported 148 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. The five PostgreSQL Vitest scenarios could not run because Docker and Vitest are unavailable in this environment; each has a failing-test commit followed by its passing implementation commit.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket02-test01.test.ts`](../../tests/tdd/spec09-ticket02-test01.test.ts) | A Customer upload with the worker stopped queues exactly one pending mirror for the document version while intake continues; rolling back registration leaves no mirror, reference or work to dispatch. | `36fc82c` → `bdf2cb6` |
| [`spec09-ticket02-test02.test.ts`](../../tests/tdd/spec09-ticket02-test02.test.ts) | Running the worker after the Order advances sends the exact validated bytes to the staff-only channel with a caption free of identifying, research, private-path and payment details, and records the channel and message ID against the correct document version. | `07f60b6` → `29e6590` |
| [`spec09-ticket02-test03.test.ts`](../../tests/tdd/spec09-ticket02-test03.test.ts) | Replaying completed mirror work sends no second copy, a second document on the same Order gets a distinct copy and message ID, and mirroring neither counts as Customer delivery nor starts Revision eligibility. | `4958e7b` → `29e6590` |
| [`spec09-ticket02-test04.test.ts`](../../tests/tdd/spec09-ticket02-test04.test.ts) | A transient Telegram failure exhausts retries while the private document stays available; Managers see the failed copy, unauthorized retries are denied, an audited Manager retry re-arms it once and records the successful reference without repeating completed copies. | `1214bbe` → `b992387` |
| [`spec09-ticket02-test05.test.ts`](../../tests/tdd/spec09-ticket02-test05.test.ts) | Withdrawn, quarantined or missing documents produce no outgoing bytes, changed document versions are rechecked, and a failed mirror leaves the Order eligible to continue fulfillment. | `d864483` → `29e6590`, `db2c0d5` |
| [`spec09-ticket02-test06.py`](../../tests/tdd/spec09-ticket02-test06.py) | Transactional mirror queueing and rollback, exact-byte redacted staff-channel delivery with recorded message reference, non-repeating replay and distinct document copies, exhausted mirror visibility with authorized audited Manager retry, and unavailable or missing document skips with fulfillment independence at the Django seam. | `db2c0d5` |

- `python -m pytest -q tests/tdd/spec09-ticket02-test06.py` passed (4 tests).
- `python -m pytest -q` reported 148 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `npx vitest run tests/tdd/spec09-ticket02-test01.test.ts` through `test05.test.ts` could not run because Docker/Vitest are unavailable in this environment.
