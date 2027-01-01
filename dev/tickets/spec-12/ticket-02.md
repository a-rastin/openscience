# Ticket-02: Verify launch configuration

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Give the deployment team a repeatable preflight check and first-launch procedure. Verify the effective configuration against isolated Telegram channels and the Manager dashboard. See [system design §17](../../system-design.md#17-deployment-and-operations).

## Files that change

- Deployment checks, Manager setup instructions, catalog initialization and redeployment procedure
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a bot without administrator access to the configured public channel. Verify one behavior at a time.

- [ ] Reject missing credentials, missing or identical channel IDs and an inaccessible channel. Verify bot administrator status in the public channel and a successful test document copy in the private channel. Record a staff review of private access limited to the bot and authorized staff.
- [ ] Verify the configured terms, Telegram contact, email address and payment help from the bot. Confirm that a named Manager can sign in with MFA.
- [ ] Initialize all six offerings once with the [agreed rates](../../system-design.md#6-end-to-end-behavior). Verify the initial master’s thesis proposal Base Price of 700 Stars.
- [ ] Change that Base Price to 710 Stars through the dashboard. Redeploy and repeat preflight. Verify 710 Stars in the dashboard and a fresh Price Offer, with no duplicate catalog rows and one active receiver.
- [ ] Report each failed check with a corrective action and withhold launch readiness until it passes. Keep credentials and private content out of output.
