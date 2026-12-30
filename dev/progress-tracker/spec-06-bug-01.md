# Spec-06 / Bug-01: Pre-checkout can approve an invalid backend response

[Bug-01](../code-review/spec-06/bug-01.md) · [Spec-06](../specs/spec-06.md)

**Status:** fixed

## What changed

- Pre-checkout handling in `handle_pre_checkout_query` defaulted `ok` to `True`, so a backend error detail, an empty `{}` response or a non-boolean `ok` such as `"false"` could still approve a payment query. The handler now approves only when the response is a dictionary, is not incomplete, has no error reason and its `ok` value is exactly `True`; everything else rejects with the Persian error message. (`bot/handlers.py`)
- The HTTP backend treated any JSON dictionary on a non-2xx response as a successful decision, so an error body such as `{"detail": "Unauthorized"}` could reach the handler as an approval. The adapter now calls `raise_for_status()` on non-2xx responses unless the payload carries both a string `reason` and a string `action`, rejecting unsuccessful HTTP responses explicitly. (`bot/backend.py`)
- Added regression scenarios for both the handler response cases and the HTTP adapter rejection of error responses. (`tests/tdd/spec06-bug01-test01.py`, `tests/tdd/spec06-bug01-test02.py`)

## Test evidence

- `tests/tdd/spec06-bug01-test01.py` — Pre-checkout approves only `{"ok": true}` and rejects `{"ok": false}`, `{"detail": "Unauthorized"}`, `{}` and `{"ok": "false"}`, asserting the Telegram answer carries the matching `ok` value and error message.
- `tests/tdd/spec06-bug01-test02.py` — The HTTP backend raises for 401, 403 and 500 responses containing only `{"detail": "Unauthorized"}` instead of returning them as decisions.

Targeted pytest run: `2 passed`. Implementation history includes failing-test and passing-fix commits `73369f3`, `731af9e`, `ae03293`, `c0b2056`.

## Files and areas touched

- `bot/handlers.py`: require explicit boolean `ok: true` for pre-checkout approval.
- `bot/backend.py`: reject unsuccessful HTTP responses unless they carry structured reason and action fields.
- `tests/tdd/spec06-bug01-test01.py`, `tests/tdd/spec06-bug01-test02.py`: handler and HTTP backend regressions.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-06-bug-01.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
