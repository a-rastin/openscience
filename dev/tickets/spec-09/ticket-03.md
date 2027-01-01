# Ticket-03: Register a complete Manager ZIP

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Let a Manager supply one complete archive per [accepted Order](../spec-08/ticket-03.md) or confirmed Revision version. Show the recorded [Synthetic Data consent](../spec-04/ticket-07.md) for manual labeling. Use confirmed Revision fixtures until [Spec-10](../../specs/spec-10.md) supplies confirmation.

## Files that change

- Manager upload view, Delivery archive validation, private storage, mirror scheduling and Audit
- Archive safety, format completeness and competing uploads scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md), [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest dashboard scenario using an authenticated Manager and isolated storage. Reject unauthorized uploads, unaccepted Orders, unconfirmed Revisions and stale versions. Show the accepted consent wording, version and time where applicable. Leave labeling to the Manager.
- [ ] Accept a valid 50,000,000-byte ZIP. Reject 50,000,001 actual bytes with a Persian request for a smaller file. A rejected upload leaves no available archive, mirror, readiness notice or payable balance change.
- [ ] Enforce a finite expansion limit while reading entries. Test excessive expansion, absolute and parent paths, links, duplicate names, unreadable or encrypted entries, a disguised ZIP and misleading file extensions. Quarantine unsafe content and never execute or render entries.
- [ ] For each of the six [offerings](../../system-design.md#6-end-to-end-behavior), reject a missing main PDF or editable DOCX. Accept a paper with just those two files. For both proposal writing offerings, proposal editing, thesis writing and thesis editing require separate PDF and HTML slides. Test each omission and reject reuse of the main PDF as slides.
- [ ] Verify the original ZIP bytes and checksum in private storage, one queued mirror and a redacted Manager audit entry. A revised archive retains its own version and Revision link without overwriting the original.
- [ ] Race two uploads for one version against PostgreSQL. Only one archive wins. An identical retry returns the existing result and a competing replacement cannot change its bytes or schedule another copy.
