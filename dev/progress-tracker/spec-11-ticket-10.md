# Spec-11 / Ticket-10: Report net external Stars receipts

[Ticket-10](../tickets/spec-11/ticket-10.md) · [Spec-11](../specs/spec-11.md)

**Status:** implemented

## What changed

- The Unfold Manager dashboard links to **Reports → External Stars receipts**. The date filter accepts Tehran Solar Hijri dates with Persian or Western digits in `YYYY/MM/DD` form. It converts the first day’s midnight and the midnight after the last day to UTC, using an inclusive start and exclusive end. Incomplete, invalid, and reversed ranges return HTTP 400 with field errors. (`openscience/settings.py`, `openscience/urls.py`, `payments/report_views.py`)
- The report adds verified XTR receipts for Wallet top-ups, Deposits, Final Payments, and Revision fees. It deducts each completed receipt-linked external refund in its completion range. Wallet spending, Wallet reversals, duplicate payment evidence, checkout approvals, unsettled attempts, and pending refunds contribute zero. (`payments/reports.py`)
- Totals and supporting entries come from a single database query. Positive receipt amounts and negative refund amounts reconcile to the displayed net, and each entry links to its existing read-only dashboard record. The report accepts only GET and HEAD. (`payments/reports.py`, `payments/report_views.py`, `payments/templates/admin/payments/external_stars.html`)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Adjacent Tehran dates](../../tests/tdd/spec11-ticket10-test01.test.ts) | Receipts immediately before, exactly at, and immediately after midnight appear once across adjacent ranges. Both numeral formats work. | `e899487` → `4e9cb8b` |
| [Invalid date ranges](../../tests/tdd/spec11-ticket10-test02.test.ts) | Reversed ranges, impossible dates, blank dates, and out-of-range years return HTTP 400 without totals. | `6c317de` → `4e81b07` |
| [Gross receipts](../../tests/tdd/spec11-ticket10-test03.test.ts) | A 100-Star top-up and a 325-Star external Deposit total 425 Stars even after the top-up credit is spent and payment evidence is replayed. Adding verified Final Payment and Revision fee receipts raises the total to 925. | `caaf461` → `1d69df8` |
| [Completed refunds](../../tests/tdd/spec11-ticket10-test04.test.ts) | A pending refund leaves 425 Stars. After completion and worker replay, the receipt day still shows 425, the completion day shows −325, and the combined range shows 100. | `d89fd7b` → `43733f6` |
| [Read-only evidence](../../tests/tdd/spec11-ticket10-test05.test.ts) | The Manager can follow each signed amount to its matching entry. The signed amounts sum to the displayed net, forged writes are rejected, and a forged total in the query string has no effect. | `8cebc24` → `e15df57` |

- `npm test -- tests/tdd/spec11-ticket10-test0{1,2,3,4,5}.test.ts` passed all five scenarios over HTTPS against isolated PostgreSQL.
- `python manage.py check --settings=openscience.test_settings` passed.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no migration drift.
