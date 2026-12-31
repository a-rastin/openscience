# Spec-09 / Ticket-06: Resolve uncertain sends and redeliver

[Ticket-06](../tickets/spec-09/ticket-06.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Every paid archive send creates a `DeliveryAttempt` with the Order, archive, work, version, recipient, kind, status and outcome. An ambiguous or malformed Telegram response records one `uncertain` attempt without a message ID or timestamp, leaves the `file_release` work uncertain and the paid Order awaiting delivery with no `DeliverySend` or Revision start, and turns a recovered stale in-flight attempt into an uncertain attempt instead of completing it. (`orders/models.py`, `orders/migrations/0022_deliveryattempt.py`, `orders/delivery.py`, `outbox/worker.py`)
- Unresolved attempts are never resent automatically or by ordinary Customer retrieval: replaying recovered work keeps the work uncertain and retrieval returns pending. Managers see the uncertainty and duplicate-message warning in read-only attempt views and a controlled resend page. (`orders/delivery.py`, `orders/admin.py`, `orders/templates/admin/orders/deliveryattempt/resend_attempt.html`, `outbox/worker.py`)
- The controlled resend denies unauthorized users, locks the attempt and Order, requires a unique Manager retry key, repeats the release checks for membership, version, archive purpose, retention, private path, size and checksum, races to one confirmed send with a redacted `resend_delivery_attempt` audit entry, retains the uncertain attempt beside its confirmation and completes the release work. (`orders/delivery.py`, `orders/admin.py`)
- After an original delivery is confirmed, Customer retrieval sends a fresh redelivery attempt through the same release checks, including after departure and rejoin or restored tampered or deleted bytes, and `first_confirmed_original_delivery` keeps the earliest confirmed original Telegram delivery as the Revision eligibility start across resends, redeliveries and confirmed revisions. (`orders/delivery.py`)

## Test evidence

The four PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment; each has a failing-test commit followed by its passing implementation commit. The two targeted Django pytest scenarios passed (4 tests), the full pytest suite reported 165 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure, and Django found no migration drift.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket06-test01.test.ts`](../../tests/tdd/spec09-ticket06-test01.test.ts) | A lost Telegram response records one uncertain delivery attempt with the Order, archive, version, recipient and unknown outcome, leaves the release work uncertain with no lease or claim, and keeps the paid Order awaiting delivery without delivery evidence or a Revision start. | `a13b506` → `d0e794e` |
| [`spec09-ticket06-test02.test.ts`](../../tests/tdd/spec09-ticket06-test02.test.ts) | Replaying recovered uncertain work or asking for retrieval sends nothing and retains the uncertain attempt, and Manager attempt list and resend pages show the uncertainty and duplicate physical-message risk. | `53d0ca3` → `d0e794e`, `64dbe2c` |
| [`spec09-ticket06-test03.test.ts`](../../tests/tdd/spec09-ticket06-test03.test.ts) | Anonymous resend is denied with no audit entry; two racing authorized resends confirm once with a redacted audit entry while retaining the uncertain attempt and the later Telegram confirmation. | `d98bc9c` → `64dbe2c` |
| [`spec09-ticket06-test04.test.ts`](../../tests/tdd/spec09-ticket06-test04.test.ts) | Controlled resend and Customer redelivery repeat membership, tampering and deletion checks, send nothing on failure, and send the retained bytes unchanged after membership returns and the file is restored. | `568169b` → `64dbe2c`, `d79541a` |
| [`spec09-ticket06-test05.py`](../../tests/tdd/spec09-ticket06-test05.py) | A confirmed original resend at message ID 101 and 10:00 UTC and a later redelivery at message ID 102 and 11:00 UTC are both retained, and a confirmed revised-version send leaves message ID 101 at 10:00 UTC as the Revision eligibility start. | `9dc8d41` → `64dbe2c`, `d79541a` |
| [`spec09-ticket06-test06.py`](../../tests/tdd/spec09-ticket06-test06.py) | The Django seam verifies uncertain attempts and replay or retrieval refusal, recovered in-flight uncertainty, unauthorized and confirmed resend with redacted audit, and release checks before resend and redelivery. | `62de1f1` → `d0e794e`, `64dbe2c`, `d79541a`, `d9df1b1` |

- `python -m pytest -q tests/tdd/spec09-ticket06-test05.py tests/tdd/spec09-ticket06-test06.py` passed (4 tests).
- `python -m pytest -q` reported 165 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npx vitest run tests/tdd/spec09-ticket06-test01.test.ts` through `test04.test.ts` could not run because Docker is unavailable in this environment.
