# Spec-05 / Ticket-03: Issue and manage Discount Codes

[Ticket-03](../tickets/spec-05/ticket-03.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added `DiscountCode` with unique code, positive amount check constraint, optional deadline, version, created/updated timestamps and many-to-many offering scope, with migration `0002_discountcode`. (`wallet/models.py`, `wallet/migrations/0002_discountcode.py`)
- Added `issue_discount_code` and `update_discount_code` to validate codes, positive whole-Star amounts, shop-wide or non-empty known offering scopes, timezone-aware deadlines and the acting Manager; reject case-insensitive duplicate codes; lock the Discount Code and check the last-seen version on edit; return the latest terms on stale edits; and write a redacted `ManagerAction` with manager, target, operation, correlation key, time and before/after terms in the same transaction so an audit failure rolls back issuance or edits. (`wallet/promotions.py`)
- Added Manager dashboard records and forms for Discount Codes with shop-wide or selected-offering scope, offering multi-selection, Tehran Solar Hijri deadline display and input, a last-seen version field, and 409 stale-edit responses showing the current terms while retaining the code identity on saves. (`wallet/admin.py`)
- Added `parse_tehran_datetime` alongside `format_tehran_datetime` to parse Persian and ASCII digit Tehran Solar Hijri datetimes into UTC instants and reject invalid dates. (`orders/services.py`)
- Extended the admin form test harness to submit multi-value fields such as multiple selected offerings. (`tests/harness/admin.ts`)
- Added seven spec-05 ticket-03 scenarios and `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket03-test01.test.ts` — A signed-in Manager issues a shop-wide 100-Star Discount Code without a deadline, and reopening it shows its amount, shop-wide scope and empty deadline.
- `tests/tdd/spec05-ticket03-test02.test.ts` — A thesis-writing-only 80-Star code displays its deadline in Tehran Solar Hijri time, persists the UTC instant, and survives removing the deadline after reload.
- `tests/tdd/spec05-ticket03-test03.py` — Multiple selected offerings are allowed, while unknown offerings, empty scopes, duplicate codes and non-positive or fractional amounts are rejected through both the service and dashboard.
- `tests/tdd/spec05-ticket03-test04.py` — Anonymous, non-staff and staff-without-permission users cannot create or edit Discount Codes and leave records and audit history unchanged.
- `tests/tdd/spec05-ticket03-test05.test.ts` — An authorized edit retains the code identity, while a stale edit returns 409 with the current amount, scope and deadline and leaves terms unchanged.
- `tests/tdd/spec05-ticket03-test06.py` — Issuance and edits commit redacted Manager audit entries naming the acting Manager, target, operation, correlation key, time and before/after terms.
- `tests/tdd/spec05-ticket03-test07.py` — A failed audit write rolls back Discount Code issuance and edits without partial terms, version changes or audit entries.

Targeted Vitest run: `3 files / 3 tests passed`. Targeted pytest run: `4 passed`. Implementation history includes commits `9e69c45`, `d9e5f59`, `e27b30e`, `bb72477`, `2c85410`, `e3953cf`, `1d61299`, `83164bd`, `17cb3d8` and `7dc3f51`.

## Files and areas touched

- `wallet/models.py`, `wallet/migrations/0002_discountcode.py`: Discount Code terms, offering scope, deadline and version.
- `wallet/promotions.py`: validation, duplicate rejection, locked versioned edits, stale conflicts and atomic Manager audit writes.
- `wallet/admin.py`: Manager Discount Code dashboard forms, Tehran Solar Hijri deadline field and stale-edit responses.
- `orders/services.py`: Tehran Solar Hijri deadline parsing to UTC.
- `tests/harness/admin.ts`: multi-value admin form submission.
- `tests/tdd/`: seven spec-05 ticket-03 scenarios and index entries.
- `dev/changelog.md`, `changelog.md`, `dev/progress-tracker/spec-05-ticket-03.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Later tickets add Discount Code redemption through intake and Wallet, allocation for installments, and spending or release of reserved credit.
