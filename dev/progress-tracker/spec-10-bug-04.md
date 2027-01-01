# Spec-10 / Bug-04: Long Revision text can break Telegram Order history

[Bug-04](../code-review/spec-10/bug-04.md) · [Spec-10](../specs/spec-10.md)

**Status:** fixed

## What changed

- Order history and Order detail inserted the full customer-provided Revision request text, so a 4,096-character request or multiple long Revisions could exceed Telegram's 4,096-character `sendMessage` limit and get the message rejected. `revision_text_preview` now bounds displayed request text to 120 characters, Order history and detail use that preview, and both add a `revision:view:<reference>` action that resolves the full stored request through `revision_content_view` with Customer ownership checks while leaving the Revision text in the database unchanged. (`revisions/services.py`, `orders/services.py`, `access/views.py`)
- Outgoing bot responses now use a chunked sender that splits oversized messages at the Telegram adapter length, keeping inline-button markup on the final chunk and truncating callback-answer text to Telegram's limit; `split_telegram_message` and `TelegramAdapter.send_message` split text on newline or space boundaries using UTF-16 code-unit length so even maximum-length Persian text stays within the limit and chunks reassemble to the original. (`outbox/telegram.py`, `bot/handlers.py`)
- Added regressions covering full-length Revision requests, multiple long Revisions on one history page, the complete-request action, oversized adapter sends and maximum-length bot messages producing valid Telegram payloads. (`tests/tdd/spec10-bug04-test01.py`)

## Test evidence

- `tests/tdd/spec10-bug04-test01.py` — Two 4,096-character Revision requests stay stored in full; Order history and detail messages stay within Telegram's limit, show bounded previews, and include a `revision:view:<reference>` button whose callback data is at most 64 bytes; following the button returns the complete request; `TelegramAdapter.send_message` splits a long message into limit-sized chunks that reassemble to the original; bot callbacks send long messages as valid Telegram chunks.

Targeted run: `python -m pytest -q tests/tdd/spec10-bug04-test01.py` passed (3 tests). Full pytest suite: 213 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing bounds test `966da0c`; bounds fix `fc9eb5b`; failing Telegram split test `97aa552`; split fix `00debdd`.

## Files and areas touched

- `revisions/services.py`: 120-character request preview and ownership-checked complete Revision content view.
- `orders/services.py`, `access/views.py`: use bounded previews in Order detail and history and expose the complete-request action.
- `outbox/telegram.py`, `bot/handlers.py`: split oversized bot and Telegram messages safely and bound callback-answer text.
- `tests/tdd/spec10-bug04-test01.py`: long Revision preview, complete view and Telegram message splitting regressions.
- `changelog.md`, `dev/progress-tracker/spec-10-bug-04.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
