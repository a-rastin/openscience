# Launch Checklist

Use this checklist with the isolated test deployment only. Stop before running
any workflow if production resources are selected (`OPENSCIENCE_ENV=test` and a
separate test project, bot and channels are required). Record
`DEPLOYMENT_VERSION` for every scenario outcome.

## Before workflows

- [ ] `python manage.py preflight` reports `Launch readiness: ready`.
- [ ] `OPENSCIENCE_ENV=test`, distinct `PUBLIC_CHANNEL_ID` and private test
      channel IDs, the test bot and a named Manager are configured.
- [ ] The isolated deployment has disposable Customer accounts and test
      channels separate from production.

## Launch workflows

Run `python manage.py launch_workflows --version <deployment version>` (or
record `DEPLOYMENT_VERSION` in the environment) and capture redacted evidence
from the bot, dashboard and test channels. Use `--evidence <path>` to retain
the redacted report. Every scenario prints `PASS` or `FAIL`, its deployment
version, outcome and redacted evidence.

- [ ] `mixed_decline_refund`: decline an Order with a 425-Star Deposit funded
      by 100 restricted Wallet credits and 325 Stars. Verify restoration of the
      original credit scope and one completed 325-Star external refund, with no
      fulfillment.
- [ ] `paid_delivery_membership`: on an accepted Order, confirm readiness alone
      releases no ZIP. Settle Final Payment and remove public-channel membership
      before release. Verify blocked access and no delivery timestamp, then
      rejoin and verify the owning Customer receives the correct ZIP. Confirm
      the first successful send starts the free Revision month.
- [ ] `free_revision_delivery`: submit a timely free Revision, confirm it as
      the Manager and verify the deadline is 96 hours after confirmation.
      Deliver the revised files under the same Order without another Final
      Payment.

## Load scenarios

Before enabling production traffic, run the repeatable load scenarios on the
isolated test deployment and retain redacted evidence:

- [ ] `python manage.py deployment_load --version <deployment version>` passes
      `slow_upload_checkout`, `transfer_capacity`, `transfer_limits`,
      `throttled_delivery` and `backlog_drainage`.
- [ ] Verify transfer limits of 20 MB for Customer uploads and 50 MB for
      outgoing ZIPs, temporary disk and memory admission bounds, cleanup after
      interruption and no partial file marked available.
- [ ] Run concurrent uploads and payments; confirm valid attempts are approved,
      unfinished validation rejects within ten seconds and approval alone
      settles nothing.
- [ ] Inject Telegram throttling and confirm no retry before the requested
      delay, failed releases stay pending, transient failures back off and
      exhausted sends surface to a Manager.
- [ ] Record workload, resource limits, `peak_update_rate`,
      `checkout_response_latency`, `oldest_pending_job_age`, `queued_file_bytes`
      and `failed_sends`; add workers under backlog and demonstrate queue
      drainage with checkout still responsive and exactly one poller.

## Upgrade and rollback

- [ ] Rehearse an isolated upgrade with a verified recovery point and retained
      previous image. Confirm the report records both images, schema
      compatibility and the recovery point, and that unknown compatibility or a
      missing backup blocks before migration.
- [ ] Observe the poller handover with no overlap, one handled update and one
      financial effect, then verify health, polling progress, worker
      completion, storage and preserved Manager pricing.
- [ ] Inject a failed release with a compatible schema and roll back to the
      previous image. Repeat health, Order, pricing and one-refund checks.
- [ ] Exercise an incompatible rollback on disposable data. Confirm polling,
      outbound work and writes pause, restore and reconcile the verified
      recovery point, and start the old image only after the incompatible
      schema is gone.
- [ ] Run `python deploy/release_decision.py` with launch, load, recovery and
      upgrade evidence. Production traffic stays withheld while any required
      check appears in `failed_checks`.

[Upgrade and rollback runbook](OPERATIONS.md#rehearse-upgrades-and-rollback)

## Disaster recovery

- [ ] Run the timed disaster recovery drill with disposable resources and
      retain the redacted results, including any failed checks and their reruns.
      [Timed recovery runbook](OPERATIONS.md#rehearse-a-timed-disaster-recovery)
- [ ] Verify the recovery point age and the outage each meet the 24-hour
      target. Record actual loss, confirm the alert reaches the operator, and
      review any unresolved file gaps before launch.

## Failures and evidence

- [ ] Record every failed check and its corrective action, fix the cause, and
      rerun only the affected checks with
      `python manage.py launch_workflows --check <scenario>`.
- [ ] Retain no tokens, personal details or document contents in command
      output or evidence files; evidence records only outcomes, amounts,
      counts, booleans and deadlines.
- [ ] Stop if production resources are selected; launch workflows refuse to
      create Customers, Orders or Telegram calls in production.
