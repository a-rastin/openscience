# Spec-01 / Bug-05: Bot username is hardcoded

[Bug-05](../code-review/spec-01/bug-05.md) · [Spec-01](../specs/spec-01.md)

**Status:** fixed

## What changed

- Replaced the hardcoded `BOT_USERNAME` in Referrals with a required `TELEGRAM_BOT_USERNAME` setting validated against Telegram's bot username format at startup, raising `ImproperlyConfigured` for missing or invalid values. (`openscience/settings.py`, `referrals/services.py`)
- Personal invitation links now point at the configured bot username instead of always using `openscience_bot`. (`referrals/services.py`)
- Added the configured username to the test harness and affected pytest environment defaults, plus bug-05 scenarios covering invitation link generation and username validation. (`tests/harness/global-setup.ts`, `tests/harness/state.ts`, `tests/tdd/spec01-bug05-test01.test.ts`, `tests/tdd/spec01-bug05-test02.py`, `tests/tdd/spec01-ticket01-test05.py`, `tests/tdd/spec01-ticket06-test04.py`)
- Recorded the new scenarios in `tests/tdd/index.md` and the project changelog under Unreleased. (`tests/tdd/index.md`, `dev/changelog.md`)

## Test evidence

- `tests/tdd/spec01-bug05-test01.test.ts` — Personal invitation links use the configured bot username.
- `tests/tdd/spec01-bug05-test02.py` — Configured bot username is validated and valid usernames are accepted.

Verified: new Vitest scenario passes (`1 passed`); new pytest scenario passes (`1 passed`), and `tests/tdd/spec01-ticket01-test05.py` plus `tests/tdd/spec01-ticket06-test04.py` also pass (`3 passed` together).

## Files and areas touched

- `referrals/`: personal invitation links read the configured bot username.
- `openscience/`: validated `TELEGRAM_BOT_USERNAME` setting.
- `tests/`: harness configured username, bug-05 scenarios, updated pytest defaults, and index entries.

## Follow-ups (later tickets)

- Fix the pre-existing Telegram ID collision between `tests/tdd/spec01-ticket05-test01.test.ts` and `tests/tdd/spec01-ticket03-test04.test.ts`.
