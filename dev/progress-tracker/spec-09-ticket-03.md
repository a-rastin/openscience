# Spec-09 / Ticket-03: Register a complete Manager ZIP

[Ticket-03](../tickets/spec-09/ticket-03.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Managers can upload a delivery ZIP from the Order admin page through a permission-checked view that shows the recorded Synthetic Data consent wording, version and time for thesis Orders while leaving labeling manual. The view and shared registration action reject unauthorized users, unaccepted Orders, unconfirmed Revisions, stale Order versions, duplicate archives and changed retries, return the latest version on stale reviews and show a Persian smaller-file prompt above 50,000,000 actual bytes; rejected uploads commit no archive, mirror work or audit entry and leave payable state unchanged. (`orders/admin.py`, `orders/templates/admin/orders/order/upload_archive.html`, `orders/templates/admin/orders/order/change_form.html`, `orders/documents.py`)
- Delivery archive validation requires a real ZIP with a `.zip` name, bounds decompressed expansion while streaming each entry, rejects absolute and parent paths, links, duplicate names, encrypted or unreadable entries, disguised content and misleading extensions, and quarantines unsafe bytes outside the private root without executing or rendering them. Format completeness requires a main PDF and editable DOCX for every offering and separate PDF and HTML slides for both proposal offerings, proposal editing, thesis writing and thesis editing, rejecting reuse of the main PDF as slides while a paper with just its two main files passes. (`orders/documents.py`)
- Accepted archives are written and verified in private storage with checksum, size, version and optional Revision, then committed with the original `FileReference`, one pending `document_mirror` outbox obligation, its `DocumentMirror` row and a redacted `ManagerAction` in one transaction while advancing the Order version. Revised archives retain their own version, bytes and Revision link without overwriting the original; competing uploads for one version serialize under the Order row lock so one archive wins, identical retries replay the existing result and replacements cannot change bytes or schedule another copy. (`orders/documents.py`, `orders/migrations/0019_filereference_unique_delivery_archive_per_order_version.py`, `orders/migrations/0020_remove_filereference_unique_delivery_archive_per_order_version.py`)

## Test evidence

The six PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment; each has a failing-test commit followed by its passing implementation commit. Four targeted archive pytest scenarios passed, the full pytest suite reported 152 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure, and Django found no migration drift.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket03-test01.test.ts`](../../tests/tdd/spec09-ticket03-test01.test.ts) | An authenticated Manager uploads a complete ZIP for an accepted Order while unauthorized, unaccepted, unconfirmed Revision and stale submissions are rejected, and the consent wording, version and time are shown without automatic labeling. | `786b1c6` → `2eb649d` |
| [`spec09-ticket03-test02.test.ts`](../../tests/tdd/spec09-ticket03-test02.test.ts) | A valid 50,000,000-byte ZIP is accepted while 50,000,001 actual bytes are rejected with a Persian smaller-file request and no archive, mirror, readiness notice or payable balance change. | `31d5ad3` → `ad6fba0` |
| [`spec09-ticket03-test03.test.ts`](../../tests/tdd/spec09-ticket03-test03.test.ts) | Excessive expansion, absolute and parent paths, links, duplicate names, encrypted or unreadable entries, a disguised ZIP and misleading extensions are rejected and quarantined without creating archives, mirrors or work. | `89d2707` → `ef79fe6` |
| [`spec09-ticket03-test04.test.ts`](../../tests/tdd/spec09-ticket03-test04.test.ts) | Each of the six offerings rejects a missing main PDF or editable DOCX, paper accepts just those two files, slide offerings require separate PDF and HTML slides for every omission, and reusing the main PDF as slides is rejected. | `f938161` → `c6a5b76` |
| [`spec09-ticket03-test05.test.ts`](../../tests/tdd/spec09-ticket03-test05.test.ts) | The original ZIP bytes and checksum are verified in private storage with one queued mirror and a redacted Manager audit entry, while a revised archive keeps its own version and Revision link without overwriting the original. | `0a2d554` → `2986332` |
| [`spec09-ticket03-test06.test.ts`](../../tests/tdd/spec09-ticket03-test06.test.ts) | Racing two uploads for one version lets one archive win; identical retries return the existing result and competing replacements cannot change its bytes, audit or scheduled mirror copy. | `7707939` → `77654f5`, `1beb0d1` |
| [`spec09-ticket03-test07.py`](../../tests/tdd/spec09-ticket03-test07.py) | Manager consent and permission guards, size and format rejection, archive safety and quarantine, verified private storage with mirror and redacted audit evidence, independent revised archives and retry idempotency work at the Django seam. | `3f260bd` → `77654f5`, `1beb0d1` |

- `python -m pytest -q tests/tdd/spec09-ticket03-test07.py` passed (4 tests).
- `python -m pytest -q` reported 152 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npx vitest run tests/tdd/spec09-ticket03-test01.test.ts` through `test06.test.ts` could not run because Docker is unavailable in this environment.
