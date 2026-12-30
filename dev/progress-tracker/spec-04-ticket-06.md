# Spec-04 / Ticket-06: Complete thesis writing intake with findings or data

[Ticket-06](../tickets/spec-04/ticket-06.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Ordered thesis writing intake as university, Degree, Major, proposal, findings, then branched on the evidence answers: a findings `yes` requires a `findings_file` upload with purpose `findings_file` and completes, while a findings `no` asks the `data` question. (`orders/intake.py`)
- A data `yes` requires a `data_file` upload with purpose `data_file` and completes; a data `no` advances to the pending `consent` question while leaving the draft incomplete and pricing blocked. (`orders/intake.py`)
- Validated every required thesis writing upload against prepared `FileReference` rows owned by the draft's Order with the expected purpose and `available=True`; missing, blank, unavailable, wrong-purpose, other-Order, same-Customer-other-Order and foreign references return `invalid_answer` without advancing the step, incrementing the version or discarding accepted answers, and resume at the outstanding upload with prior answers intact. (`orders/intake.py`)
- Added Persian prompts and yes/no/consent options for `findings_file`, `data`, `data_file` and `consent` so the evidence conversation renders through aiogram with discard controls. (`orders/intake.py`)
- Added five spec-04 ticket-06 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket06-test01.test.ts` — Thesis writing asks university, one of the five Degrees and free-text Major, rejects blank university/Major and unsupported Degrees, accepts an unfamiliar Major at every Degree, and presents the proposal upload prompt.
- `tests/tdd/spec04-ticket06-test02.test.ts` — Proposal upload rejects missing, blank, unavailable, wrong-purpose, other-Order, same-Customer-other-Order and foreign references with `invalid_answer`, then resumes at proposal with prior answers intact and completes on an eligible reference.
- `tests/tdd/spec04-ticket06-test03.test.ts` — Findings `yes` requires a `findings_file` reference, rejects ineligible references without advancing or discarding the answer, skips the data question and completes without consent or optional questions.
- `tests/tdd/spec04-ticket06-test04.test.ts` — Findings `no` asks about data, data `yes` requires a `data_file` reference, rejects ineligible references, and completes once an eligible data file is accepted.
- `tests/tdd/spec04-ticket06-test05.test.ts` — Missing promised files never count as negative answers, only two explicit negative answers reach the consent question, and a Price Offer request at consent returns 409 with no persisted Price Offer.
- `tests/tdd/spec04-ticket06-test06.py` — Persian aiogram conversation renders thesis findings and data questions and upload prompts, rejects plain text on the file step, offers discard, and keeps callbacks within Telegram's 64-byte limit.

Targeted Vitest run: `5 files / 5 tests passed`. Pytest targeted run for ticket-06: `1 passed`. Implementation history includes commits `17c8f89` (findings file and data skip), `b77744b` (data file requirement) and `7848874` (consent boundary), with scenario coverage in `af3dfa0`, `bf5d026`, `53a5480`, `008d0be`, `9d42f55` and `5c990e0`.

## Files and areas touched

- `orders/intake.py`: thesis writing evidence branching, upload validation for `proposal`, `findings_file` and `data_file`, Persian evidence prompts and `consent` question.
- `tests/tdd/`: five spec-04 ticket-06 Vitest scenarios, one pytest scenario and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-06.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-07 handles the consent question: refusal or silence stops pricing, and affirmative consent records exact wording, version, Customer, Order and time for Manager review.
- Ticket-08 adds optional instructions and Discount Code redemption after valid thesis writing answers.
- Later storage work replaces prepared private file references with durable upload handling; Price Offers are presented only after valid intake.
