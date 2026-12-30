# Ticket-01: Seed the Catalog and display Persian prices

[Spec-03 · Catalog, Price Offers and fixed Quotes](../../specs/spec-03.md)

## What to build

Populate the Catalog once from the [initial rates and Degree tables](../../system-design.md#6-end-to-end-behavior). Connect the existing Persian prices view to current terms. Browsing prices requires no Order.

## Files that change

- Catalog module, PostgreSQL migrations and deployment seed step
- Access prices view, Persian bot rendering and scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with Django constraint tests and aiogram rendering tests.

- [ ] Compare all 14 rates with literal expectations from the design. Thesis proposal writing and thesis writing each have five Degree rates. Research project proposal writing, proposal editing, thesis editing and paper writing each have one rate independent of Degree.
- [ ] Reject duplicate current rates, including duplicates for offerings without a Degree. Equal Base Prices for distinct Degrees remain independently editable.
- [ ] A member opening قیمت‌ها or /price sees all six offerings in Persian with applicable Degrees, standard and Rush totals in Stars and durations in days. A master’s thesis shows 2,500 for 21 days and 3,300 for seven days.
- [ ] The existing membership check still protects prices. Browsing creates no Order, Price Offer or Quote.
- [ ] Change the PhD thesis Base Price in the test database and rerun deployment seeding. The edit and version survive, the professional doctorate stays at 2,800 Stars and exactly 14 rates remain.
