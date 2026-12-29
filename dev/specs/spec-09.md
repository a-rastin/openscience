# Spec-09: Private documents, readiness and delivery

## Order of work

1. Validate and persist private uploads and queue separate channel copies.
2. Register a complete archive version and notify the Customer when ready.
3. Authorize each send, record delivery evidence and manage retained copies.

## Implementation Decisions

Limit Customer uploads to 20 MB and outgoing ZIPs to 50 MB. Check actual bytes, size and type. Quarantine unsafe content and never execute uploads. Explain size errors in Persian and ask for smaller files without advancing. Store bytes outside the web root before availability. Bind private key, checksum, size, purpose, version and optional Revision to the Order. Mirror each document asynchronously to the staff-only private channel. Record message references and expose failed mirrors for retry without blocking delivery.

For accepted Orders and confirmed Revisions, take one Manager ZIP per version. Bound expansion and reject traversal, links, duplicate names, unreadable entries and missing formats. Require main PDF and editable DOCX for all six offerings. Proposals and theses, including editing, also require separate PDF and HTML slides. Show consent to the Manager for manual Synthetic Data labeling. Preserve original bytes.

Commit original readiness with the required notice and enable Final Payment. Queue release on settlement. For revised files use [Revision completion](spec-10.md). Before each send or redelivery verify version, owner, payment, checksum, retention and fresh membership. Keep paid work pending through departure or failure. Record uncertain sends for controlled resend. Preserve the first confirmed original send’s Telegram message ID and timestamp.

Keep files available until authorized deletion. Review retention periodically. On deletion block access, cancel queued copies, remove private bytes, request channel removals and track unverified results. Reapply deletion records after restore.

## Files that change

Delivery metadata and send records, storage and Telegram adapters, Manager upload and retention views, Customer retrieval and archive scenarios.

## Risks

Channel copies can outlive private bytes. A lost Telegram response can result in duplicate messages.

## Proof

- Test both size limits and one byte over, disguised types, excessive expansion and every rejected archive case. Missing slides block thesis editing but a paper with both main documents passes.
- Fail the mirror, verify readiness and deny unpaid release. Pay, leave, rejoin and retrieve. Tampering blocks release. Verify successful bytes match the Manager upload.
- Simulate an unknown send, controlled resend and redelivery. Only the first confirmed send starts eligibility. Delete with a queued mirror and verify no restored or queued copy becomes accessible.

## Out of Scope

Automatic document labeling and removal of copies already downloaded by recipients.

## Further Notes

[Background work](spec-02.md) handles retry and [operations](spec-12.md) governs transfer capacity.
