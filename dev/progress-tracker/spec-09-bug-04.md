# Spec-09 / Bug-04: Manager retry can duplicate an active document mirror

[Bug-04](../code-review/spec-09/bug-04.md) · [Spec-09](../specs/spec-09.md)

**Status:** fixed

## What changed

- A Manager retry accepted `pending` mirror work and cleared its active lease, so a retry during an in-flight Telegram upload could invalidate the worker's claim, let a second worker upload another copy and discard the first upload's message reference. Retry eligibility is now resolved by `mirror_retry_conflict_reason`, which rejects work with a valid lease as `mirror_active`, allows exhausted work and genuinely failed pending work with a recorded attempt and failure reason, and rejects fresh or otherwise pending work as `mirror_not_retryable`. (`orders/documents.py`)
- The dashboard hides the retry control for active work and reports `This mirror is currently in progress.` when a retry conflicts with a valid lease, while preserving existing completion and document-unavailability messages. (`orders/admin.py`)
- `record_work_outcome` now saves successful `document_mirror` evidence (channel, message ID and send time) before the stale-claim check, so a worker that loses its claim still preserves the external upload result without overwriting a newer claim, outcome or completion. (`outbox/worker.py`)
- Added concurrency and regression tests covering a Manager retry racing an active upload, rejection of fresh work with re-arming of recorded failure, and preservation of successful mirror evidence from a stale worker after claim loss. (`tests/tdd/spec09-bug04-test01.py`)

## Test evidence

- `tests/tdd/spec09-bug04-test01.py` — Manager retry during an active upload is rejected with `mirror_active`, no duplicate upload or audit entry is created, and the first upload's message ID is recorded; fresh work is not retryable while a recorded failure can be re-armed; a stale worker that loses its claim preserves the successful mirror channel, message ID and send time while leaving the newer claim's work pending.

Targeted spec-09 tests passed (13 tests). Full pytest suite: 174 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing tests `bb05e65`; passing fix `65acbbc`.

## Files and areas touched

- `orders/documents.py`: fence Manager mirror retries against active leases and restrict retry to exhausted or genuinely failed work.
- `orders/admin.py`: hide the retry control for active conflicts and show an in-progress message.
- `outbox/worker.py`: preserve successful mirror evidence from workers that lost their claim.
- `tests/tdd/spec09-bug04-test01.py`: active-retry concurrency, retry eligibility and stale-worker evidence coverage.
- `changelog.md`, `dev/progress-tracker/spec-09-bug-04.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
