# Spec-01 / Ticket-02: Enforce public channel membership

[Ticket-02](../tickets/spec-01/ticket-02.md) · [Spec-01](../specs/spec-01.md)

**Status:** implemented

## What changed

- Added Telegram `getChatMember` membership gating for Customer interactions, allowing creator, administrator, member, and restricted participants with `is_member=true`, returning 403 with a Persian join prompt and fresh-check action for restricted nonmembers, departed, and banned Customers, and failing closed with 503 and a Persian retry prompt for timeouts or inconclusive results. (`access/membership.py`, `access/views.py`)
- Applied the membership gate on every private update except `successful_payment` and `refund_request`, so payment evidence and pending refund routing continue during membership denial or check failure. (`access/views.py`)
- Added Persian membership configuration for the Telegram API base URL, public channel ID, and join URL. (`openscience/settings.py`)
- Added the aiogram `/paysupport` handler that answers directly from configured Telegram and email support contacts without forwarding to the protected backend or exposing Order or payment details. (`bot/handlers.py`)
- Extended the isolated Vitest harness with a controllable fake Telegram Bot API server for membership statuses, timeouts, and call assertions. (`tests/harness/global-setup.ts`, `tests/harness/state.ts`)
- Recorded rationale for the membership decisions: payment evidence/refund bypass, local `/paysupport` handling, and fail-closed inconclusive checks. (`dev/why/access.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec01-ticket02-test01.test.ts` — public channel membership gates Customer interactions by `getChatMember` status: owners, administrators, members, and restricted members proceed; restricted nonmembers, departed, and banned Customers receive 403 with join link and check action.
- `tests/tdd/spec01-ticket02-test02.test.ts` — timeouts and inconclusive membership results return 503 with retry action and no protected data even after a successful check; confirmed denial returns 403.
- `tests/tdd/spec01-ticket02-test03.py` — `/paysupport` from denial and timeout access prompts returns configured help contacts without Order or payment details.
- `tests/tdd/spec01-ticket02-test04.test.ts` — departed Customer cannot reopen an old protected button, rejoining and rechecking restores access without changing payment state, and payment evidence continues.
- `tests/tdd/spec01-ticket02-test05.test.ts` — membership denial and timeout still route incoming payment evidence and pending refund requests.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `access/`: membership check module, private update gating, payment and refund route exemption.
- `openscience/`: Telegram API base URL and public channel settings.
- `bot/`: `/paysupport` message handling from configured support contacts.
- `tests/harness/`, `tests/tdd/`: fake Telegram Bot API server support and ticket-02 scenarios.
- `dev/why/`: membership and payment-help rationale records.

## Follow-ups (later tickets)

- Update persistence, replay/stale-version protection, and background work (`spec-02`).
- Settlement and refund processing verification separately from membership routing (`spec-06`).
- Persian navigation, help, and Order history surfaces gated by the membership check.
