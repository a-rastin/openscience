# Spec-11 / Ticket-09: Track outstanding and overdue work

[Ticket-09](../tickets/spec-11/ticket-09.md) · [Spec-11](../specs/spec-11.md)

**Status:** implemented

## What changed

- Added a read-only Unfold work-list page at `admin:reports_work_list` with a shared Manager permission check, state and deadline filters, and a 400 response for unsupported deadline filters. The page shows outstanding amounts, pending refunds, unfulfilled Orders, overdue Orders and overdue Revisions with links to their Customer, Order and originating work item. (`reports/queries.py`, `reports/views.py`, `reports/admin.py`, `reports/templates/admin/reports/work_lists.html`, `openscience/settings.py`)
- Outstanding amounts list unpaid PaymentObligations for Deposit and Final Payment with applied credit from active or pending attempts and remaining Stars, plus payable Revision fees awaiting fee payment, while excluding settled amounts and declined Orders. Pending refunds group unresolved RefundPortion rows by incomplete refund work, show only unresolved portions, link the work, Order and original Deposit, and remove a refund once its work and portions complete. (`reports/queries.py`, `reports/views.py`, `reports/templates/admin/reports/work_lists.html`)
- Unfulfilled Orders, overdue Orders and overdue Revisions compare applicable deadlines with the controlled clock, keeping deadlines at the current instant unfulfilled and becoming overdue only after they pass, while excluding declined Orders and delivered Orders or Revisions. Deadlines display in Tehran Solar Hijri time, and Revision rows link to the exact Revision version anchor, with matching `revision-version-<version>` anchors added to the Revision version history. (`reports/queries.py`, `reports/views.py`, `revisions/admin.py`, `reports/templates/admin/reports/work_lists.html`)
- Added Order `(state, due_at)` and Revision `(status, due_at)` indexes with migrations to support work-list state and deadline filtering. (`orders/models.py`, `orders/migrations/0025_order_orders_state_due_idx.py`, `revisions/models.py`, `revisions/migrations/0007_revision_revisions_status_due_idx.py`)

## Test evidence

The five ticket-09 scenarios cover overdue Revisions linking to their exact Revision version with a Tehran Solar Hijri deadline and excluding delivered or future Revisions; outstanding Deposit, Final Payment and Revision fee amounts with applied credit, remaining Stars and omission of settled and declined amounts; pending refunds showing only unresolved portions with the original Deposit link until completion; unfulfilled Orders, overdue Orders and overdue Revisions around the controlled clock boundary with declined and delivered work excluded; and mixed-record state/deadline filtering with the required indexes. Targeted Django pytest passed (5 tests), and Django found no migration drift.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec11-ticket09-test01.test.ts`](../../tests/tdd/spec11-ticket09-test01.test.ts), [`spec11-ticket09-test01.py`](../../tests/tdd/spec11-ticket09-test01.py) | Overdue Revision links to its exact Revision version with a Tehran Solar Hijri deadline. | `5739b43` -> `85cc39b` |
| [`spec11-ticket09-test02.test.ts`](../../tests/tdd/spec11-ticket09-test02.test.ts), [`spec11-ticket09-test02.py`](../../tests/tdd/spec11-ticket09-test02.py) | Outstanding amounts separate purposes, show applied credit and remaining Stars, and omit settled amounts. | `2068847` -> `dad0722` |
| [`spec11-ticket09-test03.test.ts`](../../tests/tdd/spec11-ticket09-test03.test.ts), [`spec11-ticket09-test03.py`](../../tests/tdd/spec11-ticket09-test03.py) | Pending refunds show only unresolved portions and link the original Deposit until complete. | `b4cc5bd` -> `dca4800` |
| [`spec11-ticket09-test04.test.ts`](../../tests/tdd/spec11-ticket09-test04.test.ts), [`spec11-ticket09-test04.py`](../../tests/tdd/spec11-ticket09-test04.py) | Unfulfilled Orders, overdue Orders and overdue Revisions follow deadlines around the controlled clock. | `1add622` -> `3a5b669` |
| [`spec11-ticket09-test05.test.ts`](../../tests/tdd/spec11-ticket09-test05.test.ts), [`spec11-ticket09-test05.py`](../../tests/tdd/spec11-ticket09-test05.py) | Work lists filter mixed records by state and deadline and are backed by indexes. | `c860d7f` -> `cde8cdb` |

- `python -m pytest -q tests/tdd/spec11-ticket09-test01.py tests/tdd/spec11-ticket09-test02.py tests/tdd/spec11-ticket09-test03.py tests/tdd/spec11-ticket09-test04.py tests/tdd/spec11-ticket09-test05.py` passed (5 tests).
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
