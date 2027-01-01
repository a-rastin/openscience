# Ticket-10: Rehearse upgrades and rollback

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Rehearse a release and both rollback paths on the isolated stack. Use the [recovery procedure](../../system-design.md#16-security-audit-reports-and-recovery) when the prior image cannot safely run against the migrated schema. See [system design §17](../../system-design.md#17-deployment-and-operations).

## Files that change

- Upgrade and rollback runbook, release checks and isolated migration scenarios
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md), [Ticket-05](ticket-05.md), [Ticket-09](ticket-09.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for an upgrade proceeding without a verified restorable backup. Verify one behavior at a time.

- [ ] Record current and candidate images, schema compatibility and a verified recovery point. Stop before migration if backup verification fails or compatibility with running processes is unknown.
- [ ] Apply a compatible migration, roll workers and web processes, then stop the old poller before starting its replacement. Use observed receiver activity to prove no overlap and verify an update spanning the handover is handled once.
- [ ] Verify database reachability, polling progress, worker completion, available storage and preserved Manager pricing. Confirm queued work completes without repeated financial effects.
- [ ] Inject a failed release with a compatible schema. Revert to the previous image and repeat the health and Order checks.
- [ ] Exercise an incompatible rollback on disposable data. Pause writes, polling and outbound work, restore and reconcile before resuming. Verify the old image never runs against the incompatible schema.
- [ ] Record the release decision with launch, load, recovery and upgrade evidence. Identify failed checks that prevent enabling production traffic. Keep the rehearsal isolated from production.
