# Spec-11 / Ticket-12: Report and reconcile outstanding Wallet credit

[Ticket-12](../tickets/spec-11/ticket-12.md) · [Spec-11](../specs/spec-11.md)

**Status:** implemented

## What changed

- The Unfold Manager dashboard links to **Reports → Outstanding Wallet credit** at `wallet_credit_report`. It reuses the Tehran Solar Hijri date range filter, converts each range to an inclusive UTC start and exclusive UTC end, and returns HTTP 400 without totals for invalid, incomplete or reversed ranges. (`openscience/settings.py`, `openscience/urls.py`, `payments/report_views.py`)
- Outstanding credit at period end is reported with opening credit before the range and net credit change in the range, summing signed Wallet ledger history through the exclusive cutoff so allocated but unspent credit counts once while top-ups, reservations, spending and reversals reconcile to the displayed total. Later activity never rewrites a reopened earlier cutoff. (`payments/reports.py`)
- The report links the total to each contributing grant with its classified source — Top-up, Discount Code, Referral Reward, Manager adjustment or Other — original offering scope restrictions, grant amount and grant-level outstanding credit. Each grant links to its read-only Wallet grant record and lists each signed ledger entry with its kind, opening-or-range period and link to its read-only Wallet ledger record. (`payments/reports.py`, `payments/templates/admin/payments/wallet_credit.html`)
- The report accepts only GET and HEAD through the Manager admin view, rejects anonymous access, ignores forged balance inputs and exposes no editable balance controls. (`payments/report_views.py`, `payments/templates/admin/payments/wallet_credit.html`)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Reserved top-up at cutoff](../../tests/tdd/spec11-ticket12-test01.test.ts), [`test01.py`](../../tests/tdd/spec11-ticket12-test01.py) | With an otherwise empty ledger, a 100-Star top-up reserved for a Deposit shows 100 net receipts, zero settled value and 100 outstanding credit despite zero available credit. | `ad4283e` → `432b4e7` |
| [Settled mixed Deposit](../../tests/tdd/spec11-ticket12-test02.test.ts), [`test02.py`](../../tests/tdd/spec11-ticket12-test02.py) | Settling a 425-Star Deposit with that reservation and 325 external Stars over the extended range shows 425 net receipts, 425 settled Deposit value and zero outstanding credit linked to contributing grants and entries. | `99ecf7d` → `3af0604` |
| [Refunded credit and grant restrictions](../../tests/tdd/spec11-ticket12-test03.test.ts), [`test03.py`](../../tests/tdd/spec11-ticket12-test03.py) | Declining the Order and completing both refund portions shows 100 net receipts, zero net Deposit value and 100 restored credit with the original shop-wide grant restrictions still visible. | `93aa908` → `92500dd` |
| [Reopened cutoffs and read-only report](../../tests/tdd/spec11-ticket12-test04.test.ts), [`test04.py`](../../tests/tdd/spec11-ticket12-test04.py) | Reopening both earlier cutoffs after the refund reproduces their original totals, later spending only affects the extended range, the dashboard link is present, writes return 405, invalid ranges return 400 without totals and anonymous access redirects to sign-in. | `a65abe5` → `8da732b` |
| [Opening credit and grant sources](../../tests/tdd/spec11-ticket12-test05.test.ts), [`test05.py`](../../tests/tdd/spec11-ticket12-test05.py) | Opening credit before the range plus range changes totals 160 across Discount Code, Referral Reward and Manager adjustment grants with their offering scopes and every ledger entry linked and reconciling to the total. | `89f92d7` → `fab7db8` |

- `pytest -q tests/tdd/spec11-ticket12-test0{1,2,3,4,5}.py` passed (5 tests).
- The Vitest dashboard scenarios could not run locally because Docker is unavailable in this environment.
- `python manage.py check --settings=openscience.test_settings` passed.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no migration drift.
