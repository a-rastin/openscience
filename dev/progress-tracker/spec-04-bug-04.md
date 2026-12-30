# Spec-04 / Bug-04 — Telegram document uploads could not advance intake

[Review report](../code-review/spec-04/bug-04.md) · [Ticket 09](../tickets/spec-04/ticket-09.md) · [Spec 04](../specs/spec-04.md)

**Status** Fixed.

## What changed

- The bot previously sent Telegram's file ID where intake expected an existing `FileReference`. Proposal editing, thesis writing, thesis editing, and paper writing now share document registration on file and comments steps.
- Intake downloads Telegram documents, checks their contents and the 20 MB limit, stores the bytes under `PRIVATE_DOCUMENT_ROOT`, and records the size and checksum. It binds the private reference to the Order and the current step before accepting the answer. Replaying an accepted Telegram update returns the recorded result without registering a second file.
- Oversized, invalid, and unavailable documents complete the Telegram update with a recoverable error. The draft stays on the current step so the Customer can send a replacement.
- Document mirroring to the staff-only channel and Customer delivery are covered by [Spec 09](../specs/spec-09.md).

## Test evidence

- [Ticket 09 scenario 08](../../tests/tdd/spec04-ticket09-test08.py) reproduced the failure with a Telegram proposal document and no existing `FileReference`. After the fix, the bot-to-Django regression passed and checked the stored proposal bytes and a comments attachment submitted with its caption.
- [Ticket 09 scenario 09](../../tests/tdd/spec04-ticket09-test09.test.ts) covers invalid, oversized, and unavailable uploads, replay, and paper intake through the Price Offer. It checks the private file's bytes and its PostgreSQL record.
- All 74 pytest tests passed. Django found no migration drift.

## Commit history

- `ad0b8d7` reproduces the intake failure with an unregistered Telegram document.
- `7dab791` registers Telegram documents privately during intake.
