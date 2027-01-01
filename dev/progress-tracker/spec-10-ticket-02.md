# Spec-10 / Ticket-02: Collect paid Revision fees

[Ticket-02](../tickets/spec-10/ticket-02.md) · [Spec-10](../specs/spec-10.md)

**Status:** implemented

## What changed

- Paid Revision requests now have end-to-end scenarios against the shared Stars checkout and settlement flow for every offering: late first requests and timely additional requests after a delivered free Revision charge 100 Stars for proposal writing and proposal editing and 350 Stars for thesis writing, thesis editing and paper writing, show zero applied Wallet credit and the full XTR amount in Persian, and expose the stored fee in Order history. (`payments/services.py`, `access/views.py`, `orders/services.py`)
- `start_revision_fee` now rejects any Revision whose `eligibility` is `free` even when a nonzero fee is stored, raising `RevisionFeeNotRequired` before a payment attempt or invoice is created, so a free entitlement cannot enter paid checkout. The scenarios also verify refusal of settled, foreign and tampered requests, resumption of the same active attempt, the shared active-attempt guard across purposes, and preservation of the fee through pre-checkout approval. (`payments/services.py`, `start_revision_fee`)
- Verified settlement records one matching receipt and moves the Revision to `awaiting_confirmation` even after membership lapses without starting a deadline or changing Wallet entries, Quote installments, Referral Rewards or outbox work. Replaying the charge under a new retry key produces one settlement while a conflicting charge enters reconciliation, and the Persian bot renders the revision fee invoice and awaiting-confirmation Order history view. (`payments/services.py`, `bot/handlers.py`)

## Test evidence

The five ticket-02 scenarios cover offering fees with zero applied credit, checkout guards and active-attempt sharing, approval and membership-lapse settlement, replay and conflicting-charge effects, and Persian bot rendering. Targeted Django pytest passed (5 tests); the full pytest suite reported 189 passed and the same 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift. The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec10-ticket02-test01.test.ts`](../../tests/tdd/spec10-ticket02-test01.test.ts), [`spec10-ticket02-test01.py`](../../tests/tdd/spec10-ticket02-test01.py) | Late and additional Revision requests charge the offering fee through checkout with zero applied Wallet credit for all six offerings. | `7703f8c` -> `328558c`, `40b9858`, `74e998b` |
| [`spec10-ticket02-test02.test.ts`](../../tests/tdd/spec10-ticket02-test02.test.ts), [`spec10-ticket02-test02.py`](../../tests/tdd/spec10-ticket02-test02.py) | Revision checkout refuses free, settled, foreign and tampered requests while resuming the same active attempt and sharing the active-attempt guard with other purposes. | `63c1e2d` -> `0faeab4`, `88faa28`, `40b9858` |
| [`spec10-ticket02-test03.test.ts`](../../tests/tdd/spec10-ticket02-test03.test.ts), [`spec10-ticket02-test03.py`](../../tests/tdd/spec10-ticket02-test03.py) | The fee stays due through invoice creation and pre-checkout approval, and verified settlement after membership lapses records a receipt and awaits Manager confirmation without starting a deadline. | `1ecda66` -> `4fc2e3c`, `88faa28`, `40b9858` |
| [`spec10-ticket02-test04.test.ts`](../../tests/tdd/spec10-ticket02-test04.test.ts), [`spec10-ticket02-test04.py`](../../tests/tdd/spec10-ticket02-test04.py) | Replaying the charge with a new retry key records one receipt and settlement, while a conflicting charge enters reconciliation without altering Wallet entries, Quote installments, Referral Rewards or outbox work. | `f4ec684`, `9993c7c` -> `4fc2e3c`, `88faa28` |
| [`spec10-ticket02-test05.py`](../../tests/tdd/spec10-ticket02-test05.py) | The Persian bot renders the Revision fee checkout invoice and awaiting-confirmation Order history view. | `1cedae5` -> `328558c`, `40b9858` |

- `python -m pytest -q tests/tdd/spec10-ticket02-test01.py tests/tdd/spec10-ticket02-test02.py tests/tdd/spec10-ticket02-test03.py tests/tdd/spec10-ticket02-test04.py tests/tdd/spec10-ticket02-test05.py` passed (5 tests).
- `python -m pytest -q` reported 189 passed and 4 pre-existing failures: three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.
