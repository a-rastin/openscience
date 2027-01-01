# Spec-11 / Ticket-03: Manage Customer records and history

[Ticket-03](../tickets/spec-11/ticket-03.md) · [Spec-11](../specs/spec-11.md)

**Status:** implemented

## What changed

- `Customer` gains a `version` field (migration `0011_customer_version`) and profile edits go through a dedicated permission-checked `edit-profile` view while the standard Customer admin record remains read-only. `update_customer_profile` validates a non-blank display name up to 255 characters, a positive expected version, correlation key and reason; locks the Customer row; increments the version; and commits a redacted `update_customer_profile` `ManagerAction` in the same transaction. Stale versions return HTTP 409 with the latest display name and version while keeping the winning edit, identical retries replay once by matching actor, target, reason, versions and a SHA-256 display-name digest stored in the redacted audit `after` value, changed input under the same key returns 409, and a database failure returns HTTP 503 without a partial change. (`access/customers.py`, `access/admin.py`, `access/models.py`, `access/migrations/0011_customer_version.py`, `access/templates/admin/access/customer/edit_profile.html`, `access/templates/admin/access/customer/change_form.html`)
- The profile action reads only display name, expected version, correlation key and reason, so forged Telegram identity, first-Deposit evidence, Wallet balance/version and invitation attribution fields are ignored and existing Wallet, Invitation, Reward and Order links stay intact. (`access/customers.py`, `access/admin.py`)
- Customer records show owned Order history linked to each `orders_order_change` detail, and invitation attribution split into inviter, invited Customers and Referral Rewards with explicit empty states. History queries live in their owning modules through `customer_order_history` and `customer_referral_history`, and the Order admin change queryset no longer hides non-review states so followed Order details open. (`access/admin.py`, `access/templates/admin/access/customer/change_form.html`, `orders/services.py`, `orders/admin.py`, `referrals/services.py`)

## Test evidence

The four ticket-03 scenarios cover two Managers editing one Customer version with winning edit preservation, stale conflict latest record/version and reviewed resubmission, valid display-name reload with redacted audit and overlong rejection without change, forged Customer/Wallet/Deposit/invitation field rejection with links intact, and Customer record history sections with Order detail links, distinct inviter/invited/rewards, and empty states. Targeted Django pytest passed (4 tests); the full pytest suite reported 228 passed and the same 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift. The PostgreSQL Vitest scenarios (`spec11-ticket03-test01.test.ts` through `spec11-ticket03-test04.test.ts`) could not run locally because Docker is unavailable in this environment.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec11-ticket03-test01.test.ts`](../../tests/tdd/spec11-ticket03-test01.test.ts), [`spec11-ticket03-test01.py`](../../tests/tdd/spec11-ticket03-test01.py) | Two Managers editing the same Customer version preserve the winning edit, return the latest record and version on stale submissions, allow reviewed resubmission, and replay an identical successful request without a second change. | `6f84077` -> `1da0708` |
| [`spec11-ticket03-test02.test.ts`](../../tests/tdd/spec11-ticket03-test02.test.ts), [`spec11-ticket03-test02.py`](../../tests/tdd/spec11-ticket03-test02.py) | Saving a valid display name reloads the record and records a redacted audit entry; overlong input is rejected without a partial change or audit entry. | `9d07299` -> `1da0708`, `29e0790` |
| [`spec11-ticket03-test03.test.ts`](../../tests/tdd/spec11-ticket03-test03.test.ts), [`spec11-ticket03-test03.py`](../../tests/tdd/spec11-ticket03-test03.py) | Direct and profile edits reject forged Telegram identity, first-Deposit, Wallet balance and invitation attribution changes while leaving existing links, balances and Rewards intact. | `c6e8419` -> `1da0708` |
| [`spec11-ticket03-test04.test.ts`](../../tests/tdd/spec11-ticket03-test04.test.ts), [`spec11-ticket03-test04.py`](../../tests/tdd/spec11-ticket03-test04.py) | Customer records distinguish owned Order history linked to correct details, inviter, invited Customers and earned Referral Rewards, and show empty history for a Customer without activity. | `440a2f2` -> `7fea173` |

- `python -m pytest -q tests/tdd/spec11-ticket03-test01.py tests/tdd/spec11-ticket03-test02.py tests/tdd/spec11-ticket03-test03.py tests/tdd/spec11-ticket03-test04.py` passed (4 tests).
- `python -m pytest -q` reported 228 passed and 4 pre-existing failures: three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- The PostgreSQL Vitest scenarios could not run locally because Docker is unavailable in this environment.
