# Spec-04 / Ticket-05: Complete paper writing intake

[Ticket-05](../tickets/spec-04/ticket-05.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Added the paper writing `source_type` step with `thesis` (`پایان‌نامه`) and `research_project` (`طرح تحقیقاتی`) choices and the Persian prompt `منبع مقاله خود را انتخاب کنید`, followed by the `source` file step whose prompt varies by the chosen source (`فایل پایان‌نامه خود را بارگذاری کنید` or `فایل طرح تحقیقاتی خود را بارگذاری کنید`). (`orders/intake.py`)
- Accepted paper source answers only from prepared `FileReference` rows owned by the draft's Order with purpose `source` and `available=True`; unavailable, wrong-purpose, other-Order, same-Customer-other-Order and foreign-Customer references return `invalid_answer` without advancing the step, incrementing the version or discarding the accepted `source_type`, and an eligible retry completes without restarting. (`orders/intake.py`)
- Rejected unsupported source choices, plain text in place of a file, missing uploads and blank references while preserving the current question, version and answers; stored distinct `source_type` and `source` answers and set `Order.intake_completed` on completion. (`orders/intake.py`)
- Added migration `0011_filereference_storage_path` for the prepared reference storage path; intake answers and bot replies expose only opaque references and never private storage paths, while the chosen source type and reference survive restart. Also persisted `main_researcher` answers on `Order.researcher_name`. (`orders/migrations/0011_filereference_storage_path.py`, `orders/intake.py`)
- Added five spec-04 ticket-05 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket05-test01.test.ts` — Paper intake completes once with a thesis source and once with a research project source, asking a source-specific Persian upload prompt after `source_type`, storing both answers and completing with only the chosen file.
- `tests/tdd/spec04-ticket05-test02.test.ts` — Unsupported source choice `book`, plain text in place of a file, missing upload and blank reference return `invalid_answer` while keeping the `source_type` answer, step and version unchanged.
- `tests/tdd/spec04-ticket05-test03.test.ts` — Missing, unavailable, wrong-purpose, other-Order, same-Customer-other-Order and foreign-Customer source references are rejected without leaking the reference or advancing, then an eligible reference completes the draft.
- `tests/tdd/spec04-ticket05-test04.test.ts` — Choosing a research project source and restarting keeps the chosen type, upload prompt and private reference; every API response after restart omits the private storage path and `/private/openscience`.
- `tests/tdd/spec04-ticket05-test05.py` — Persian aiogram conversation renders both paper source choices and their upload prompts, rejects plain text on the file step, offers discard, and keeps callbacks within Telegram's 64-byte limit.

Targeted Vitest run: `4 files / 4 tests passed`. Pytest targeted run for ticket-05: `1 passed`. Implementation history includes commit `7738830` (paper source intake and storage-path migration) with scenario coverage in `c4798d2`, `063d100`, `7748085`, `8d636f6`, `d86ead9`, and `c555d46`.

## Files and areas touched

- `orders/intake.py`: paper source type and upload prompts, file-reference validation for `source`, distinct stored paper answers and completion flag.
- `orders/migrations/0011_filereference_storage_path.py`: storage path column on prepared file references.
- `tests/tdd/`: five spec-04 ticket-05 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-05.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-08 adds optional instructions and Discount Code redemption after valid paper writing answers.
- Later storage work replaces prepared private file references with durable upload handling; Price Offers are presented only after valid intake.
