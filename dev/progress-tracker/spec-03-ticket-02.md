# Spec-03 / Ticket-02: Manage rates with version checks and audited history

[Ticket-02](../tickets/spec-03/ticket-02.md) · [Spec-03](../specs/spec-03.md)

**Status:** implemented

## What changed

- Added the Unfold dashboard rate editor for authenticated Managers with editable Base Price, Rush surcharge and both durations, read-only offering/Degree identity, disabled add/delete, and a required last-seen `version` field. (`catalog/admin.py`, `RateAdmin`, `RateAdminForm`)
- Added `update_rate` and `validate_rate_terms`, which require whole-Star positive terms with a positive Rush surcharge and `rush_days < standard_days`, lock the `Rate` row, reject stale versions with a 409 response showing the latest terms and version, advance the version once on success, and leave terms, version and history unchanged on invalid input or conflict. (`catalog/services.py`)
- Added the `audit` app with the `ManagerAction` model, initial migration and read-only Unfold admin registering manager, target, operation, correlation key, time and redacted before/after terms; the rate update writes its history entry inside the same transaction so a failed history write rolls back the edit. (`audit/models.py`, `audit/migrations/0001_initial.py`, `audit/admin.py`, `catalog/services.py`, `openscience/settings.py`)
- Added Manager session and admin form helpers to the test harness and five ticket-02 scenarios covering dashboard edits and Persian prices after redeployment, Manager-only saves and read-only history, failed-history rollback, competing saves on one version, and invalid edits. (`tests/harness/admin.ts`, `tests/tdd/`)
- Recorded rationale for explicit last-seen version checks and transactional read-only Manager action history. (`dev/why/catalog.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec03-ticket02-test01.test.ts` — A Manager edits PhD thesis terms in the dashboard and the Persian prices view shows them after redeployment; the professional doctorate stays at 2,800 and 3,600 for 21 / 7 days.
- `tests/tdd/spec03-ticket02-test02.py` — Only an authenticated Manager can save rates; a committed edit creates one Manager action entry, and the history admin is read-only.
- `tests/tdd/spec03-ticket02-test03.py` — A failed history write rolls back the Catalog rate edit and version.
- `tests/tdd/spec03-ticket02-test04.test.ts` — Competing dashboard saves against one version let one advance once and show the other the latest conflict.
- `tests/tdd/spec03-ticket02-test05.py` — Invalid rate edits leave terms, version and history unchanged.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior. Targeted pytest: `7 passed` (including ticket-01 scenarios). Vitest: `spec03-ticket02-test01.test.ts` and `spec03-ticket02-test04.test.ts` each passed individually; no full-suite run was claimed for this ticket.

## Files and areas touched

- `catalog/`: `RateAdmin`, `RateAdminForm`, `validate_rate_terms`, `update_rate` and version-conflict handling.
- `audit/`: `ManagerAction` model, initial migration and read-only Unfold admin.
- `openscience/settings.py`: registered the `audit` app.
- `tests/harness/admin.ts`, `tests/tdd/`: Manager admin session/form helpers, five ticket-02 scenarios and index entries.
- `dev/why/`, `dev/changelog.md`, `dev/progress-tracker/spec-03-ticket-02.md`: rationale, changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Present both standard and Rush options for complete intake and fix selected terms atomically with a Quote and separate obligations.
- Create Quotes and selection views that reject stale option buttons when Catalog terms change.
