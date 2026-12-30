# Spec-03 / Ticket-01: Seed the Catalog and display Persian prices

[Ticket-01](../tickets/spec-03/ticket-01.md) · [Spec-03](../specs/spec-03.md)

**Status:** implemented

## What changed

- Added the `catalog` Django app with `Degree`, `Offering` and versioned `Rate` models, migrations `0001_initial` and `0002_seed_catalog`, and database constraints for positive Base Price, Rush surcharge and durations, `rush_days < standard_days`, one current rate per offering/Degree and partial uniqueness for Degree-less offerings. (`catalog/models.py`, `catalog/migrations/0001_initial.py`, `openscience/settings.py`)
- Added initial catalog seed data in `catalog/seed.py` with 5 Degrees, 6 offerings and 14 rates matching the design table, including five Degree rates each for thesis proposal writing and thesis writing and one Degree-independent rate each for research project proposals, proposal editing, thesis editing and paper writing. (`catalog/seed.py`, `catalog/migrations/0002_seed_catalog.py`)
- Added idempotent `seed_catalog` management command using insert-only `get_or_create` semantics so rerunning deployment seeding preserves Manager edits and versions, and wired it into isolated test deployment setup. (`catalog/management/commands/seed_catalog.py`, `tests/harness/global-setup.ts`)
- Connected the `prices` view to current Catalog terms, rendering all six offerings with applicable Degrees, standard and Rush totals in Stars and durations in days for `/price` and the Persian `قیمت‌ها` menu button while keeping membership protection and creating no Order, Price Offer or Quote. (`catalog/services.py`, `access/views.py`)
- Recorded rationale for insert-only seeding and the partial Degree-less uniqueness constraint. (`dev/why/catalog.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec03-ticket01-test01.test.ts` — A member opening prices sees all six offerings in Persian with standard and Rush totals and durations, including a master's thesis at 2,500 Stars for 21 days and 3,300 for seven days; nonmembers are denied and browsing creates no related records.
- `tests/tdd/spec03-ticket01-test02.py` — Initial Catalog contains all 14 expected rates; duplicate current rates are rejected, including Degree-less offerings; equal Base Prices for distinct Degrees remain independently editable.
- `tests/tdd/spec03-ticket01-test03.py` — The bot renders Catalog Persian prices for `/price` and the `قیمت‌ها` menu button.
- `tests/tdd/spec03-ticket01-test04.test.ts` — Rerunning deployment seeding preserves a PhD thesis Base Price edit and version, keeps the professional doctorate at 2,800 Stars and leaves exactly 14 rates.

All four scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior. Full suite verification: `npm test` 68 files / 69 tests passed; `.venv/bin/pytest -q` 42 passed.

## Files and areas touched

- `catalog/`: `Degree`, `Offering` and `Rate` models and constraints, initial seed data, idempotent support module and management command, `prices_view` service and migrations.
- `access/views.py`: `prices` destination served from current Catalog terms.
- `openscience/settings.py`: registered the `catalog` app.
- `tests/harness/`, `tests/tdd/`: deployment seed step, four spec-03 ticket-01 scenarios and index entries.
- `dev/why/`, `dev/changelog.md`, `dev/progress-tracker/spec-03-ticket-01.md`: rationale, changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Add versioned Manager rate editing and audited history with conflict checks.
- Present standard and Rush options for complete intake and fix selected terms atomically with a Quote and separate obligations.
