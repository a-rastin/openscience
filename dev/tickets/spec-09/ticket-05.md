# Ticket-05: Deliver paid files and support retrieval

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Use the release work already queued by Payments and let Customers retrieve retained files from Persian Order history. Route both paths through the same Delivery interface. Supply the first confirmed original send to [Revision eligibility](../../specs/spec-10.md).

## Files that change

- Customer retrieval, Delivery send records, outbox worker, private storage and Telegram adapters
- Release authorization, rejoining and delivery evidence scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario that settles Final Payment through private HTTP and captures outgoing bytes with a Telegram adapter. Leave the public channel before dispatch. Send nothing, preserve paid awaiting delivery and offer a Persian rejoin action. An inconclusive membership check also blocks sending and permits retry.
- [ ] Rejoin and retrieve the pending version. Verify a fresh membership check immediately before sending to the owning Customer in private chat. Concurrent retrieval and queued release must not duplicate the initial successful send.
- [ ] Exercise both automatic release and retrieval. Reject a different owner, wrong Order or version, unpaid obligation, non-delivery document, unavailable or deleted file and checksum mismatch. Change the stored bytes after queueing and verify no bytes leave storage for Telegram.
- [ ] Simulate a definite send failure. Keep the paid work pending without delivery evidence and retry under [background work rules](../../specs/spec-02.md). A failed staff mirror cannot prevent a successful Customer send.
- [ ] Compare the sent ZIP byte for byte with the Manager upload. Only on Telegram confirmation mark the Order delivered and persist the original version, recipient, message ID and Telegram timestamp in UTC. Use a different worker clock to prove that the Telegram timestamp starts eligibility. Replaying completed work preserves that evidence.
