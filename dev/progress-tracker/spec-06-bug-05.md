# Spec-06 / Bug-05: Top-up amounts lack upper-bound validation

[Bug-05](../code-review/spec-06/bug-05.md) · [Spec-06](../specs/spec-06.md)

**Status:** fixed

## What changed

- `parse_top_up_amount` accepted any positive integer, including values above the Telegram Stars limit of 10,000 and above the PostgreSQL integer capacity used by `PaymentAttempt.amount_due` and `external_amount`, so persistence could fail instead of returning a Persian validation message. It now defines `MAX_TOP_UP_STARS = 10_000`, rejects overlong digit strings before conversion, and rejects amounts above that bound with `InvalidTopUpAmount`. (`payments/services.py`)
- Leading zeros are stripped before the length check, so padded input that resolves to a supported amount remains valid while zero and above-limit amounts are rejected.
- Added the top-up upper-bound regression covering the maximum, maximum plus one, excessively long numeric input, and attempt creation refusal. (`tests/tdd/spec06-bug05-test01.py`)

## Test evidence

- `tests/tdd/spec06-bug05-test01.py` — `parse_top_up_amount` accepts the 10,000-Star maximum as text and integer and rejects 10,001, 19-digit values and 5,000-digit input with `InvalidTopUpAmount`. `start_top_up` with 10,001 raises `InvalidTopUpAmount` and creates no `PaymentAttempt`.

Targeted pytest run: `2 passed`. Implementation history includes failing-test commit `15b25b5` and passing-fix commit `0e34e92`.

## Files and areas touched

- `payments/services.py`: add `MAX_TOP_UP_STARS` and bound validation in `parse_top_up_amount`.
- `tests/tdd/spec06-bug05-test01.py`: top-up maximum and over-limit regression.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-06-bug-05.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
