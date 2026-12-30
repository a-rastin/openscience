# Ticket-02: Enforce first eligible invitation attribution

[Spec-07 · Invitations and Referral Rewards](../../specs/spec-07.md)

## What to build

Resolve a personal link on authenticated Telegram entry. Attribute the verified sender to the first eligible inviter before the sender’s [first settled Deposit](../spec-06/ticket-02.md). Preserve that relationship across subsequent visits.

## Files that change

- Access handling of Telegram start messages and Referrals attribution rules
- Invitation entry and statistics scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario attempting to close an invitation cycle through private HTTP against isolated PostgreSQL.

- [ ] When B opens A’s link with `/start <token>` and passes access checks, keep B as the signed-in Customer. Persist A as inviter, B as invited Customer and the UTC attribution time. A’s count increases by one and no Wallet credit is granted.
- [ ] Failed access checks, unknown tokens and self-links create no attribution and leave the Customer eligible for a later valid link.
- [ ] Replaying A’s link or opening C’s link leaves B’s original inviter, attribution time and all counts unchanged. Reject replacement even with a fresh retry key.
- [ ] If A invited B, reject B inviting A. If B then invites C, reject C inviting A. Preserve every previously accepted invitation.
- [ ] Starting checkout or approving pre-checkout leaves attribution open. After the first Deposit settles on any Order, reject a first invitation even when the Customer starts another Order.
