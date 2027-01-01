# Ticket-01: Store Customer uploads privately

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Extend the existing private document registration used by [editing](../spec-04/ticket-04.md), [paper writing](../spec-04/ticket-05.md) and [thesis writing](../spec-04/ticket-06.md). Let intake advance only when the validated document is available to its Order. Use the same document identity for later delivery versions and [Revision](../../specs/spec-10.md) attachments.

## Files that change

- Orders intake, Delivery file records, private storage and Telegram adapters, Persian bot prompts
- Upload validation, access and recovery scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario through private HTTP using isolated storage and a Telegram adapter that supplies known bytes. Accept a valid 20,000,000-byte document. Reject 20,000,001 bytes even when Telegram omits or understates the size. Ask for a smaller file in Persian and preserve the current step and prior answers.
- [ ] Check actual content against the expected type and reported size. Reject an executable disguised as a PDF, a malformed Office document and a truncated download. Quarantine unsafe content outside normal access. Never execute uploads or make rejected bytes available for download or copying.
- [ ] Persist accepted bytes outside the web root before exposing a reference. Verify the stored bytes, private key, independently calculated checksum, actual size, purpose, version, Order and optional Revision association. Keep private paths out of responses and logs.
- [ ] Require current membership and ownership. Reject a reference borrowed from another Order, even for the same Customer. Verify authorized Manager access through [Order review](../spec-08/ticket-01.md).
- [ ] Simulate a storage write failure. No available reference or intake advancement survives. Retry successfully and replay the same submission without duplicating the document or advancing twice.
