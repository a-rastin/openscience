# Spec-09 / Ticket-01: Store Customer uploads privately

[Ticket-01](../tickets/spec-09/ticket-01.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Intake uploads enforce the 20,000,000-byte limit on the downloaded content as well as the declared Telegram size, return Persian document error prompts for oversized, invalid and unavailable files, and keep the current step and prior answers unchanged. (`orders/documents.py`, `access/views.py`)
- Upload validation identifies the actual content kind and checks it against the file name and MIME type, rejects executables, malformed Office archives and truncated downloads, quarantines unsafe or malformed bytes outside the private document root, and never creates a downloadable reference for rejected content. (`orders/documents.py`, `openscience/settings.py`, `bot/handlers.py`)
- Accepted bytes are written to a temporary file under the private root, atomically replaced, read back and verified for size and checksum before a `FileReference` is created with its checksum, size, purpose, version and optional Revision bound to the owning Order. Responses omit private paths. (`orders/documents.py`, `orders/models.py`, `orders/migrations/0017_filereference_revision_filereference_version.py`)
- Storage failures raise a distinct retryable error that leaves the update unfinished with no reference or intake advancement; replaying the same update and retry key after recovery creates one document and advances intake once. Document references remain owner-scoped and authorized Manager review downloads record a redacted audit entry. (`orders/documents.py`, `orders/models.py`, `orders/admin.py`)

## Test evidence

The four PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment; each has a failing-test commit followed by its passing implementation commit. The document version and revision binding pytest scenario passed, and the full pytest suite reported 144 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket01-test01.test.ts`](../../tests/tdd/spec09-ticket01-test01.test.ts) | A valid 20,000,000-byte document advances intake; 20,000,001 bytes are rejected even when Telegram omits or understates the size, with a Persian smaller-file prompt and unchanged step, answers and file count. | `0df4069` → `0a2abfc` |
| [`spec09-ticket01-test02.test.ts`](../../tests/tdd/spec09-ticket01-test02.test.ts) | An executable disguised as a PDF, a malformed Office document and a truncated download are rejected without advancing intake or exposing private paths; unsafe bytes are quarantined outside normal access and never executed. | `d847b0f` → `b0e007a` |
| [`spec09-ticket01-test03.test.ts`](../../tests/tdd/spec09-ticket01-test03.test.ts) | Accepted bytes persist outside the web root with matching checksum, size, purpose, version and Order, omit private paths from responses and logs, reject borrowed references across Orders, replay without duplicates, and allow authorized audited Manager downloads. | `feb7237` → `119f445` |
| [`spec09-ticket01-test04.test.ts`](../../tests/tdd/spec09-ticket01-test04.test.ts) | A simulated storage write failure leaves no reference, committed retry or intake advancement; retrying the same submission creates one document and replays without advancing twice. | `b83aaa9` → `49380ce` |
| [`spec09-ticket01-test05.py`](../../tests/tdd/spec09-ticket01-test05.py) | Document registration binds version and optional Revision to the owning Order, rejects a foreign Revision or invalid version, and stores verified bytes with checksum and size. | `2ee22b3` → `f02c8a1` |

- `python -m pytest -q tests/tdd/spec09-ticket01-test05.py` passed (1 test).
- `python -m pytest -q` reported 144 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npm test -- tests/tdd/spec09-ticket01-test01.test.ts` could not run because Docker is unavailable to start PostgreSQL.
