# Ticket-03: Exercise launch workflows

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Run the [Customer and Manager workflows](../../system-design.md#11-lifecycles) against the isolated deployment. Capture redacted evidence from the bot, dashboard and test channels for each launch check. See [system design §17](../../system-design.md#17-deployment-and-operations).

## Files that change

- Launch checklist, isolated Order fixtures and end-to-end scenarios
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a paid Customer leaving the public channel before ZIP release. Verify one behavior at a time.

- [ ] Use the test bot, isolated channels, named Manager and disposable Customer accounts. Record the deployment version and outcome for each scenario. Stop if production resources are selected.
- [ ] Decline an Order with a 425-Star Deposit funded by 100 restricted Wallet credits and 325 Stars. Verify restoration of the original credit scope and one completed 325-Star external refund.
- [ ] On a separate accepted Order, confirm that readiness alone releases no ZIP. Settle Final Payment and remove membership before release. Verify blocked access and no delivery timestamp. Rejoin and verify the owning Customer receives the correct ZIP and the first successful send starts the free Revision month.
- [ ] Submit a timely free Revision, confirm it as the Manager and verify a deadline 96 hours after confirmation. Deliver the revised files under the same Order without another Final Payment.
- [ ] Record failures and rerun the affected checks after correction. Retain no tokens, personal details or document contents in the evidence.
