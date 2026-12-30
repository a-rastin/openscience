# Spec-04 / Ticket-02: Complete thesis proposal intake

[Ticket-02](../tickets/spec-04/ticket-02.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Completed `thesis_proposal` intake in order through university, Degree, Major, title, study type, student, supervisors and optional advisors, reusing the ticket-01 ordered steps, ten study types, five Degrees and validation; missing required answers leave the draft on the same step, version and answers. (`orders/intake.py`)
- Saved the answered title on `Order.title` with a 255-character limit, preserving the title when an unlisted study type is rejected. (`orders/intake.py`)
- Set `Order.intake_completed = True` when the final step completes intake and returned the Persian completion result. (`orders/intake.py`)
- Exposed the Persian `رد کردن` skip control for optional steps with action `intake:answer:<reference>:<step>:<version>`; skipping advisors stores an empty string answer. (`orders/intake.py`)
- Added five spec-04 ticket-02 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket02-test01.test.ts` — Thesis proposal asks university, Degree, Major, title, study type, student, supervisors and optional advisors in order; blank required answers keep the same step, version and answers; the title is saved on `Order.title` and completion stores the completed draft and answers.
- `tests/tdd/spec04-ticket02-test02.test.ts` — All five Degrees render with their labels and persist with an unfamiliar free-text Major, including `professional_doctorate` and `phd` sharing the same base price; completion sets `intake_completed`.
- `tests/tdd/spec04-ticket02-test03.test.ts` — All ten study types render, `نوع مطالعه را نمی‌دانم` is accepted, and an unlisted callback or text is rejected on the same step without losing the title.
- `tests/tdd/spec04-ticket02-test04.test.ts` — Supervisors are accepted and, after server restart and cache clear, student and supervisors remain attached to each Customer's draft; advisors can be supplied or skipped with `رد کردن`, with skipped advisors stored as an empty string and both paths setting `intake_completed`.
- `tests/tdd/spec04-ticket02-test05.py` — Persian aiogram conversation renders the ordered prompts, five Degree buttons, ten study-type choices, advisors skip control and completion message while persisting the title, Degree and completion flag.

Targeted Vitest run: `4 files / 4 tests passed`. Pytest targeted run: `1 passed`. Implementation evidence includes commit `169c333` for the title save; completion and skip behavior are covered by the ticket-02 scenarios.

## Files and areas touched

- `orders/intake.py`: thesis proposal intake flow, title persistence and length validation, completion flag and optional skip control.
- `tests/tdd/`: five spec-04 ticket-02 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-02.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-08 adds optional extra instructions and Discount Code entry after valid thesis proposal answers.
- Later tickets cover uploads and findings for thesis writing, the remaining offerings, and Synthetic Data consent; Price Offers are presented only after valid intake.
