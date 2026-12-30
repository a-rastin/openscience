# Spec-04 / Ticket-03: Complete research project proposal intake

[Ticket-03](../tickets/spec-04/ticket-03.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Ordered the `research_proposal` intake steps as university, project title, study type, main researcher and optional other researchers, without Degree, Major or supervisor steps. (`orders/intake.py`)
- Added a research-project-specific Persian prompt for the project title plus the required `main_researcher` and optional `other_researchers` question definitions, reusing the existing ten study-type choices, unknown-choice validation, blank required-answer rejection and optional skip control. (`orders/intake.py`)
- Added four spec-04 ticket-03 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket03-test01.test.ts` — Research project intake asks university, project title and study type with the ten original choices, omits Degree/Major/supervisor prompts, rejects an unknown study-type callback without advancing, and accepts `نوع مطالعه را نمی‌دانم`.
- `tests/tdd/spec04-ticket03-test02.test.ts` — Other researchers cannot be submitted before the required main researcher, a blank main researcher answer preserves the title and study type, and saving the main researcher advances to optional other researchers and stores the Order title and researcher name.
- `tests/tdd/spec04-ticket03-test03.test.ts` — Other researchers can be supplied or skipped after restart, both paths complete intake, and each Order retains its own Customer owner and main researcher.
- `tests/tdd/spec04-ticket03-test04.py` — Persian aiogram conversation renders the research project prompts, ten study-type choices, skip control and completion message while storing the Order against the Customer.

Targeted Vitest run: 3 files / 3 tests passed. Pytest targeted run for ticket-03: 1 passed. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `orders/intake.py`: research project step order, research title prompt override, main and other researcher question definitions.
- `tests/tdd/`: four spec-04 ticket-03 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-03.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-08 adds optional instructions and Discount Code redemption after valid research project answers.
- Later tickets cover the remaining offerings, uploads and Synthetic Data consent; Price Offers are presented only after valid intake.
