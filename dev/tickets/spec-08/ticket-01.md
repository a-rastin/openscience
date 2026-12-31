# Ticket-01: Review Orders with settled Deposits

[Spec-08 · Order review, deadlines and declined Deposits](../../specs/spec-08.md)

## What to build

Use the awaiting-review state from [Deposit settlement](../spec-06/ticket-02.md) to populate the Manager work list and the Customer’s Persian Order history. Give the Manager a read-only view of the exact Order version under review.

## Files that change

- Orders dashboard, document access and Persian Order status views
- Review eligibility, funding and access scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario that settles a Deposit through private HTTP against isolated PostgreSQL. Exercise the dashboard with an authenticated Manager session.

- [ ] An unpaid Order and a checkout approved without settlement stay off the list. Settle Deposits using Wallet credit alone, Stars alone and mixed funding. Each Order appears once, even after receipt replay, and its owner sees «در انتظار بررسی».
- [ ] Open an Order and verify its current version, latest answers, instructions, source documents and selected Quote. For a 425-Star Deposit show 100 Wallet credits and 325 external Stars against the same Order.
- [ ] For a thesis without findings or data, show the [Synthetic Data consent](../spec-04/ticket-07.md) with the accepted wording, version, Customer and time. A thesis with findings shows its document without implying consent.
- [ ] Require Manager authorization for the list and each document download. Audit document access and keep private paths and payment payloads out of the views. Check membership and ownership on Customer requests.
- [ ] Orders that have left review disappear from the list. Verify with accepted and declined fixtures until the decision actions are available.
