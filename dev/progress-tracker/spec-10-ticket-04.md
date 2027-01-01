# Spec-10 / Ticket-04: Confirm a Revision and start its deadline

[Ticket-04](../tickets/spec-10/ticket-04.md) · [Spec-10](../specs/spec-10.md)

**Status:** implemented

## What changed

- Managers review Revisions in a read-only dashboard showing the current text or Word document, full version history with submission times, fee status and confirmed deadline in Tehran Solar Hijri time. Opening a document checks permission, Order and Revision version references, availability, deletion and private-root containment before streaming the bytes, and records a redacted `download_revision_document` audit entry without contents, storage path or checksum. (`revisions/admin.py`, `revisions/templates/admin/revisions/revision/change_form.html`, `revisions/templates/admin/revisions/revision/confirm_revision.html`)
- `confirm_revision` authorizes a Manager with change permission, locks the Order and Revision, requires the reviewed version, and accepts only free Revisions or Paid Revisions with a settled fee, rejecting unpaid requests even after pre-checkout approval and already-confirmed Revisions. Confirmation commits the confirmed version, confirmation instant, fixed 96-hour deadline, Order Revision deadline fields and a redacted `confirm_revision` audit entry in one transaction, so audit failure rolls back the transition. Replays return the original commitment, changed input under the same key conflicts, a two-Manager race records one transition, a losing amendment is rejected while winning amendments require fresh review, and earlier Revision and Order acceptance deadlines remain unchanged. (`revisions/models.py`, `revisions/migrations/0006_revision_confirmed_at_revision_due_at.py`, `revisions/services.py`)
- Confirmed Revision deadlines are shown in Tehran Solar Hijri time in Persian Order history alongside dashboard and detail views. (`access/views.py`)

## Test evidence

The five ticket-04 scenarios cover dashboard review and audited document access, fee gating with timely free amendments, the amendment-confirmation race, the exact 96-hour deadline and Tehran history display, and confirmation replay with a two-Manager race and preserved deadlines. Targeted Django pytest passed (5 tests); the full pytest suite reported 199 passed and the same 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift. The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec10-ticket04-test01.test.ts`](../../tests/tdd/spec10-ticket04-test01.test.ts), [`spec10-ticket04-test01.py`](../../tests/tdd/spec10-ticket04-test01.py) | Managers inspect the current request, version history and fee status, and opening a Word document is authorized, audited without contents or storage details, and denied to unauthorized staff. | `dde48a7` -> `9e9a935` |
| [`spec10-ticket04-test02.test.ts`](../../tests/tdd/spec10-ticket04-test02.test.ts), [`spec10-ticket04-test02.py`](../../tests/tdd/spec10-ticket04-test02.py) | Confirmation requires a free Revision or settled fee, rejects an unpaid request after pre-checkout approval, and keeps a timely free submission free after the cutoff when amended. | `71338d9` -> `fa3dd6d` |
| [`spec10-ticket04-test03.test.ts`](../../tests/tdd/spec10-ticket04-test03.test.ts), [`spec10-ticket04-test03.py`](../../tests/tdd/spec10-ticket04-test03.py) | A winning amendment shows the latest version for fresh review without starting a deadline, while winning confirmation rejects replacement and preserves the reviewed content. | `11abba2` -> `fa3dd6d` |
| [`spec10-ticket04-test04.test.ts`](../../tests/tdd/spec10-ticket04-test04.test.ts), [`spec10-ticket04-test04.py`](../../tests/tdd/spec10-ticket04-test04.py) | Confirmation at 2027-01-01 10:00 UTC sets a 2027-01-05 10:00 UTC deadline exactly 96 hours later, shows Tehran Solar Hijri time on the dashboard and in Persian Order history, and rolls back on audit failure. | `468c225` -> `e0f3fd3` |
| [`spec10-ticket04-test05.test.ts`](../../tests/tdd/spec10-ticket04-test05.test.ts), [`spec10-ticket04-test05.py`](../../tests/tdd/spec10-ticket04-test05.py) | Replaying confirmation and racing two Managers records one transition without shifting the deadline, rejects later amendments, and preserves earlier Revision and Order acceptance deadlines. | `c83285f` -> `9e9a935`, `fa3dd6d` |

- `python -m pytest -q tests/tdd/spec10-ticket04-test01.py tests/tdd/spec10-ticket04-test02.py tests/tdd/spec10-ticket04-test03.py tests/tdd/spec10-ticket04-test04.py tests/tdd/spec10-ticket04-test05.py` passed (5 tests).
- `python -m pytest -q` reported 199 passed and 4 pre-existing failures: three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.
