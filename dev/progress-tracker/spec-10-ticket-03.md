# Spec-10 / Ticket-03: Amend an open Revision

[Ticket-03](../tickets/spec-10/ticket-03.md) · [Spec-10](../specs/spec-10.md)

**Status:** implemented

## What changed

- Customers can replace an open Revision's text or validated Word document before Manager confirmation, retaining every accepted version with its submission time and showing the latest content in Persian Order history and detail. Each amendment advances the Revision version, stores a `RevisionVersion` snapshot, and leaves the original submission time, eligibility, free claim, fee, payment reference and settlement state unchanged without creating another fee or payment attempt. (`revisions/models.py`, `revisions/migrations/0004_revisionversion.py`, `revisions/migrations/0005_revisionprompt_revision_revisionprompt_version.py`, `revisions/services.py`, `access/views.py`, `orders/services.py`)
- Amendments recheck ownership and membership, apply the same Word-only document checks as submission, and reject blank text, invalid Word content, oversized files and another Order's file without advancing the version or losing prior content; accepted revised files are registered as new document versions bound to the Revision. (`revisions/services.py`, `access/views.py`, `bot/handlers.py`)
- Amendments require the expected Revision version under Order and Revision locks, so competing replacements accept one version and return a conflict with the latest version while identical retries replay once without adding a version and changed content under the same key conflicts. Prompt replies bind the Revision and version, and confirmed or delivered Revisions reject direct amendments and stale bot actions while preserving locked content and deadline. (`revisions/services.py`, `access/views.py`, `bot/handlers.py`)

## Test evidence

The five ticket-03 scenarios cover replacement history and latest Persian content, payment-state preservation across paid statuses, access rechecks and rejected content, version conflicts and retry idempotency, and locked confirmed/delivered Revisions with stale bot actions. Targeted Django pytest passed (5 tests); the full pytest suite reported 194 passed and the same 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift. The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec10-ticket03-test01.test.ts`](../../tests/tdd/spec10-ticket03-test01.test.ts), [`spec10-ticket03-test01.py`](../../tests/tdd/spec10-ticket03-test01.py) | A Customer replaces Revision text with a Word document then text while retaining all three versions with submission times and showing the latest content in Persian Order history. | `40d651c` -> `a750b21` |
| [`spec10-ticket03-test02.test.ts`](../../tests/tdd/spec10-ticket03-test02.test.ts), [`spec10-ticket03-test02.py`](../../tests/tdd/spec10-ticket03-test02.py) | Paid Revision amendments preserve original submission time, eligibility, fee, payment reference and settlement state before and after payment without creating another fee. | `319e120` -> `d361edd` |
| [`spec10-ticket03-test03.test.ts`](../../tests/tdd/spec10-ticket03-test03.test.ts), [`spec10-ticket03-test03.py`](../../tests/tdd/spec10-ticket03-test03.py) | Amendments recheck ownership and membership, reject blank text, invalid Word content, oversized files and foreign-Order files without advancing the version, and version accepted files. | `3ed1717` -> `21aa727` |
| [`spec10-ticket03-test04.test.ts`](../../tests/tdd/spec10-ticket03-test04.test.ts), [`spec10-ticket03-test04.py`](../../tests/tdd/spec10-ticket03-test04.py) | Competing replacements of one version accept one winner and return a conflict with the latest version, while identical retries replay once and changed content under the same key conflicts. | `049bffb` -> `f60c751` |
| [`spec10-ticket03-test05.test.ts`](../../tests/tdd/spec10-ticket03-test05.test.ts), [`spec10-ticket03-test05.py`](../../tests/tdd/spec10-ticket03-test05.py) | Confirmed and delivered Revisions reject amendments and stale bot actions while preserving locked content and deadline. | `600824a` -> `25583c6` |

- `python -m pytest -q tests/tdd/spec10-ticket03-test01.py tests/tdd/spec10-ticket03-test02.py tests/tdd/spec10-ticket03-test03.py tests/tdd/spec10-ticket03-test04.py tests/tdd/spec10-ticket03-test05.py` passed (5 tests).
- `python -m pytest -q` reported 194 passed and 4 pre-existing failures: three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.
