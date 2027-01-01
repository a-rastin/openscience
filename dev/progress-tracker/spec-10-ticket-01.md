# Spec-10 / Ticket-01: Submit a Revision and determine eligibility

[Ticket-01](../tickets/spec-10/ticket-01.md) · [Spec-10](../specs/spec-10.md)

**Status:** implemented

## What changed

- Customers can start a Revision prompt from delivered Order history and submit nonblank request text through the private HTTP interface or Persian bot conversation. `submit_revision` locks the Order, checks ownership and eligibility, stores the decision with version 1, returns the Revision reference, version, submission time, eligibility, fee and next action, and replays identical retry keys once while rejecting changed input under the same key. (`revisions/services.py`, `revisions/models.py`, `access/views.py`, `orders/services.py`, `bot/handlers.py`)
- Word submissions reuse the shared private upload validation with a Word-only content check, accepting validated DOCX files and rejecting empty content, disguised or oversized files and foreign-Order references without creating a Revision or free claim; rejected attempts leave no side effects and a later valid submission uses its own time. (`orders/documents.py`, `revisions/services.py`, `access/views.py`)
- Revision eligibility requires a delivered Order with a confirmed original delivery, reads the first confirmed original Telegram send as its start, and adds one Solar Hijri month at the same Tehran wall time with clamping to the last valid target day and an inclusive cutoff; readiness, payment, staff copies, opening the archive and redelivery leave the cutoff unchanged. Ownership, private chat and fresh membership denials return safe Persian responses. (`revisions/services.py`, `access/views.py`, `bot/handlers.py`)
- One open Revision (`awaiting_fee`, `awaiting_confirmation`, `confirmed`) and one free claim per Order are enforced by partial unique database constraints, with paid requests using the 100- or 350-Star offering fee schedule, entering `awaiting_fee` or `awaiting_confirmation` while leaving the Order and Quote intact. (`revisions/models.py`, `revisions/migrations/0002_revisionprompt_revision_document_reference_and_more.py`, `revisions/migrations/0003_remove_revision_one_free_revision_per_order_and_more.py`)

## Test evidence

The six ticket-01 scenarios cover text submission, Word validation, denial and membership timing, Solar Hijri cutoff and redelivery invariance, offering fees and prior claims, and concurrent submission/replay behavior. Targeted Django pytest passed (8 tests); the full pytest suite reported 184 passed and the same 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift. The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec10-ticket01-test01.test.ts`](../../tests/tdd/spec10-ticket01-test01.test.ts), [`spec10-ticket01-test01.py`](../../tests/tdd/spec10-ticket01-test01.py) | A Customer submits nonblank revision text from delivered Order history and receives the Revision reference, version, submission time, eligibility, fee and next action. | `053a820` -> `40b9858`, `eb4f7cf` |
| [`spec10-ticket01-test02.test.ts`](../../tests/tdd/spec10-ticket01-test02.test.ts), [`spec10-ticket01-test02.py`](../../tests/tdd/spec10-ticket01-test02.py) | Revision accepts a validated Word document and rejects empty, disguised, oversized and foreign-Order submissions without creating a Revision, file reference or free claim. | `01d4dde` -> `859ab82` |
| [`spec10-ticket01-test03.test.ts`](../../tests/tdd/spec10-ticket01-test03.test.ts), [`spec10-ticket01-test03.py`](../../tests/tdd/spec10-ticket01-test03.py) | Revision denies foreign Customers, lapsed or uncertain membership and Orders without a confirmed original send, waits through membership lapse and starts the month only at the successful original send after rejoining. | `634f1a6`, `c3de8e1` -> `40b9858`, `634ebb1` |
| [`spec10-ticket01-test04.test.ts`](../../tests/tdd/spec10-ticket01-test04.test.ts), [`spec10-ticket01-test04.py`](../../tests/tdd/spec10-ticket01-test04.py) | Revision adds one Solar Hijri month at the Tehran wall time, clamps to the last valid day and includes the cutoff instant while redelivery leaves the cutoff unchanged. | `b1cd8b4` -> `07ed244` |
| [`spec10-ticket01-test05.test.ts`](../../tests/tdd/spec10-ticket01-test05.test.ts), [`spec10-ticket01-test05.py`](../../tests/tdd/spec10-ticket01-test05.py) | Revision charges the offering fee for late or previously claimed requests and saves one free claim or paid request while leaving Orders and Quotes intact. | `a538c6c` -> `74e998b`, `40b9858` |
| [`spec10-ticket01-test06.test.ts`](../../tests/tdd/spec10-ticket01-test06.test.ts), [`spec10-ticket01-test06.py`](../../tests/tdd/spec10-ticket01-test06.py) | Racing revision submissions commit one open request and at most one free claim, block a second request while awaiting payment, replay identical input once and reject changed input under the same key. | `6a1c991` -> `5706773`, `eb4f7cf`, `40b9858` |

- `python -m pytest -q tests/tdd/spec10-ticket01-test01.py tests/tdd/spec10-ticket01-test02.py tests/tdd/spec10-ticket01-test03.py tests/tdd/spec10-ticket01-test04.py tests/tdd/spec10-ticket01-test05.py tests/tdd/spec10-ticket01-test06.py` passed (8 tests).
- `python -m pytest -q` reported 184 passed and 4 pre-existing failures: three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npx vitest run tests/tdd/spec10-ticket01-test01.test.ts` could not run because Docker is unavailable in this environment.
