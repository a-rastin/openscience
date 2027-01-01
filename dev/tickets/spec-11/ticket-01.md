# Ticket-01: Secure Manager dashboard sessions

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Protect Django Unfold through Caddy HTTPS using the [named Manager access rules](../../system-design.md#16-security-audit-reports-and-recovery). Extend the existing sign-in flow and Manager action history.

## Files that change

- Caddy routing, Django session and MFA settings, Unfold sign-in and Audit
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a password-only attempt to open a protected dashboard page. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Expose only the dashboard through public HTTPS. Verify that the private bot interface and private files cannot be reached through Caddy.
- [ ] Reject anonymous access, a missing or invalid second factor and an expired session on both dashboard pages and direct action URLs. Exercise throttling at the configured failure limit and verify recovery after the configured delay.
- [ ] Sign in two different named Managers with MFA. Both have full dashboard access without separate permission tiers. Verify Secure and HttpOnly session cookies and that logout invalidates the session.
- [ ] Reject a forged write with a missing or invalid CSRF token. Accept a valid submission and derive its actor from the authenticated session even when the request supplies another identity.
- [ ] Trace each successful sign-in to the correct Manager, time, operation, target and correlation key. Keep credentials, second factors and session tokens out of history and logs.
