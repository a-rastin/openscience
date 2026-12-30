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
