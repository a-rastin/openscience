# Ticket-03: Amend an open Revision

[Spec-10 · Free and paid Revisions](../../specs/spec-10.md)

## What to build

Let the Customer replace the current request with text or a validated Word document until Manager confirmation. Keep each accepted version available for review under the same Revision.

## Files that change

- Revisions amendment history, private document references, private HTTP interface and Persian bot views
- Replacement, history and competing amendment scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario through private HTTP. Submit text before the cutoff, replace it with a Word document after the cutoff, then replace the document with text. Show the latest content in Persian Order history and retain all three versions in order with their submission times.
- [ ] Preserve the original submission time, eligibility, free claim and fee through every replacement. Amend a paid request while awaiting payment and again while awaiting confirmation. Preserve its payment reference and settlement state without creating another fee.
- [ ] Recheck ownership and membership on each amendment. Apply the [same document checks](../spec-09/ticket-01.md) as submission. Reject blank text, invalid Word content and another Order’s file without advancing the version or losing prior content.
- [ ] Race two replacements of the same version against PostgreSQL. Accept one and return a conflict with the latest version to the other. An identical retry adds no version. Reject changed content under the same retry key.
- [ ] Reject amendments to confirmed or delivered Revisions, including a stale bot action. Preserve the locked content and deadline. Use confirmed fixtures until [Manager confirmation](ticket-04.md) is available.
