# Audit

## Audit and financial history are immutable at the model boundary and redacted on persistence

**Id:** cdd91557-7266-4fda-baa7-fccc356f8492
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-11 implementation decisions; ticket-02 acceptance criteria; commits b727eca, 11ccbc9, 586bec6, 074960d, 1b73f20
**Revisit when:** dashboard history moves off Django admin, or a non-admin Manager interface needs to write audited mutations

`ManagerAction` rejects edits and deletes in `save()` and `delete()` and in queryset `update()` and `delete()`, and redacts `before`, `after` and `reason` on persistence through `audit/redaction.py`; the audit history admin re-redacts displayed values. Unfold registrations for audit, financial and lifecycle records disable bulk actions and direct changes, while authorized mutations remain on dedicated permission-checked endpoints that derive the Manager from the session, require reason and correlation keys, and commit the change with its audit entry in one transaction. Failure logs record only the operation and failure class, and staff-channel captions use only whitelisted document purposes.

**Reason:** spec-11 prohibits direct dashboard edits to lifecycle flags, financial history and audit records and excludes names, research text, email addresses, tokens and payment payloads from logs and channel captions. Enforcing immutability and redaction at the model boundary prevents admin form flags, bulk actions or other call sites from bypassing the read-only surface or leaking a new payload, while keeping business mutations on dedicated actions preserves locking, version checks, retry replay and correlation tracing.

**Rejected alternative:** rely only on read-only admin registrations and redaction at individual call sites. Rejected because bulk admin actions, direct ORM writes and newly added actions could bypass view-level flags or omit redaction, while tests exercise direct model and queryset updates alongside forged dashboard requests.
