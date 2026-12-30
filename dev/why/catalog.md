# Catalog

## Seeding inserts missing catalog entries once without overwriting rate edits

**Id:** d0ff24c8-cf25-411c-8384-d1371222e928
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-03 implementation decisions; system-design §17; ticket-01 acceptance criteria; commits 7393ef4, 2b607c5
**Revisit when:** catalog maintenance moves to a Manager editor or initial rates require corrective data migrations

`seed_catalog` resolves Offerings and Degrees by unique key and Rates by offering and degree, using `get_or_create` defaults only for missing rows, so existing prices, durations and versions are left untouched. The data migration `0002_seed_catalog` seeds a fresh database, while the idempotent `seed_catalog` management command is wired into deployment test setup and can be rerun safely.

**Reason:** first launch and test setup need the initial design rates, but operations require rerunning deployment to preserve Manager price edits and versions. Insert-only seeding keeps a fresh database populated and makes repeated seeding a no-op for existing rows.

**Rejected alternative:** upsert rates on every deployment with initial values as update defaults. Rejected because rerunning deployment would overwrite Manager edits and disturb stored versions.

## Rate uniqueness includes a partial constraint for Degree-less offerings

**Id:** 19f8afd7-d5ae-4bde-b140-45a6b3b8ac65
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-03 implementation decisions; ticket-01 acceptance criteria; commits aef046f, 2b05957
**Revisit when:** rates gain effective dates or historical periods, or offerings without a Degree are removed

`Rate` enforces one current rate per `(offering, degree)` with a unique constraint and additionally enforces one current rate per `offering` where `degree` is null with a partial unique constraint. Check constraints require positive Base Price, Rush surcharge and durations, and require `rush_days < standard_days`.

**Reason:** PostgreSQL treats NULL values as distinct in a composite unique constraint, so the `(offering, degree)` constraint alone would accept duplicate current rates for Degree-less offerings. The partial unique constraint lets the database reject both duplicate cases while distinct Degrees with equal Base Prices remain separate editable rows.

**Rejected alternative:** rely only on `unique_current_rate_per_offering_degree`. Rejected because duplicate Degree-less rates would pass PostgreSQL uniqueness.

## Manager rate edits use a last-seen version and commit audit history atomically

**Id:** 8b580a8b-0266-4a86-b3de-0ecbc1b5ad69
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-03 ticket-02 acceptance criteria; system-design §16; commits 262d528, 0a81c2d, 259e551, d2ab901, a55d184
**Revisit when:** rate editing moves out of Django admin, version history replaces current-rate rows, or other audited Manager edits need a shared action model

Each successful rate edit requires the last seen `version`, locks the `Rate` row, validates whole-Star positive terms and `rush_days < standard_days`, increments `version` once, and writes a `ManagerAction` with manager, target, operation, correlation key and before/after terms inside the same transaction. A stale version returns HTTP 409 on the dashboard edit response with the latest terms and version, while a failed history write rolls back the rate change. The audit list is registered read-only with add, change and delete disabled.

**Reason:** system design §16 requires pricing changes to record actor, time, target and redacted before/after values committed alongside the change, with dashboard edits to the audit trail blocked. Row locking plus an explicit version field serializes competing dashboard saves against PostgreSQL so a stale form cannot silently overwrite newer terms; the 409 response lets the Manager see the winning terms before retrying. Keeping the audit insert in the same `transaction.atomic()` block makes the rate update and its history one commit or neither.

**Rejected alternative:** reuse Django admin's `LogEntry` or record history from model signals. Rejected because admin log entries omit redacted before/after term snapshots and are not written inside the same locked transaction as the rate update, while signals can fire for non-dashboard writes and cannot easily supply the acting Manager or enforce rollback with the edit.
