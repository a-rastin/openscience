# Spec-11 / Ticket-11: Report settled installments and Revision fees

[Ticket-11](../tickets/spec-11/ticket-11.md) · [Spec-11](../specs/spec-11.md)

**Status:** implemented

## What changed

- The Unfold Manager dashboard links to **Reports → Settled installments and Revision fees** at `settled_value_report`. It reuses the Tehran Solar Hijri date range filter, converts each range to an inclusive UTC start and exclusive UTC end, and returns HTTP 400 without totals for invalid, incomplete or reversed ranges. (`openscience/settings.py`, `openscience/urls.py`, `payments/report_views.py`)
- Settled value is reported separately from external Stars receipts and grouped by Deposit, Final Payment and Revision fee, then by Wallet credit or External Stars. Wallet ledger spends and reversals on installment allocations and verified external receipts contribute once; top-ups, unpaid fees, reservations, checkout approvals and unrelated allocations are excluded, so a mixed-funded Deposit contributes its full value once. (`payments/reports.py`)
- Completed Wallet reversals and completed external refund portions reduce the original purpose and source in the period they occur. Wallet reversals follow their original allocation attempt, while external portions follow their linked receipt or original charge ID; a pending external refund leaves external net value in place until completion. (`payments/reports.py`)
- Each net, purpose and source subtotal links to its signed settlement and reversal entries, which in turn link to their read-only Wallet ledger, payment receipt or refund portion records. The report accepts only GET and HEAD. (`payments/reports.py`, `payments/report_views.py`, `payments/templates/admin/payments/settled_value.html`)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Mixed Deposit](../../tests/tdd/spec11-ticket11-test01.test.ts), [`test01.py`](../../tests/tdd/spec11-ticket11-test01.py) | A 425-Star Deposit funded by 100 Wallet credit and 325 external Stars contributes 425 once while a 100-Star top-up adds no settled value. | `7b7827d` → `9df2bb9` |
| [Final Payment and paid Revision](../../tests/tdd/spec11-ticket11-test02.test.ts), [`test02.py`](../../tests/tdd/spec11-ticket11-test02.py) | A fully Wallet-funded Final Payment adds 425 and a paid 100-Star Revision adds 100 under their own purposes and sources; unpaid fees, reservations and checkout approvals add nothing. | `1291f0b` → `4616d23` |
| [Reversal attribution](../../tests/tdd/spec11-ticket11-test03.test.ts), [`test03.py`](../../tests/tdd/spec11-ticket11-test03.py) | A completed Wallet reversal reduces Deposit Wallet value by 100 in its day while 325 external remains pending, and the completed external refund reduces External value by 325 on its day; the combined range nets to zero. | `6a0000d` → `1e985c6` |
| [Linked subtotals](../../tests/tdd/spec11-ticket11-test04.test.ts), [`test04.py`](../../tests/tdd/spec11-ticket11-test04.py) | Each subtotal links to its committed receipts, ledger entries and refund portions, and the signed entries reconcile to the purpose, source and net totals. | `4096240` → `3dc6dfb` |
| [Repeated confirmation and read-only report](../../tests/tdd/spec11-ticket11-test05.test.ts), [`test05.py`](../../tests/tdd/spec11-ticket11-test05.py) | A repeated completed refund confirmation leaves totals and entry counts unchanged in the original and later periods. Writes are rejected, invalid ranges return 400 without totals, and anonymous access redirects to sign-in. | `a10974a` → `1e985c6` |

- `pytest -q tests/tdd/spec11-ticket11-test0{1,2,3,4,5}.py` passed (5 tests).
- The full pytest suite reported 261 passed and 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and `tests/tdd/spec04-ticket08-test05.py`.
- The Vitest dashboard scenarios could not run locally because Docker is unavailable in this environment.
- `python manage.py check --settings=openscience.test_settings` passed.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no migration drift.
