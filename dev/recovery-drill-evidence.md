# Disaster recovery rehearsal

The isolated fixture passed on 1 January 2027 using Kiri, PostgreSQL 17 and
Valkey. The fixture ran the backup, restore, reconciliation, replay and receiver
code with disposable data. A loopback adapter supplied Telegram updates, Stars
history and send outcomes. The off-host store and private keyring were held
outside the disposable source database and document storage. The fixture
exercised freshness exit codes and checked systemd alert routing. Delivery to
the operator's alert destination and live Telegram remain launch checks.

## Timeline and targets

| Event | UTC |
| --- | --- |
| Latest verified backup cutoff | 16:05:04.612 |
| Simulated loss of source database and files | 16:05:08.883 |
| Isolated recovery started | 16:05:09.661 |
| Verified resumption | 16:05:59.425 |

| Measure | Observed | Target | Result |
| --- | ---: | ---: | --- |
| Recovery point age at the incident | 4.271 seconds | At most 24 hours | Met |
| Outage from incident to verified resumption | 50.542 seconds | At most 24 hours | Met |
| Recovery work from start to verified resumption | 49.764 seconds | | |
| Business records missing after reconciliation | 0 of 42 compared | | |
| Files still unavailable after reconciliation | 1 injected gap | | |

The authorized deletion was reapplied and excluded from involuntary loss.
Validation matched the intact archive hash, all checked Quote splits and the
25-Star Wallet baseline. Reconciliation posted the new 75-Star top-up once and
preserved the completed refund. The recovered Wallet ledger totaled 100 Stars.
The unresolved refund stayed held, with one attempted send before the outage
and the same count at verified resumption.

Normal writes, polling and dispatch stayed paused during isolated validation.
One receiver progressed after reconciliation, and one throttled notification
retried successfully. The owning member received an archive matching the
independent hash. Another member received a 404 and the deleted archive
request received a 409. Both denied requests produced zero file sends.

## Failures and reruns

| Observation | Corrective action and result |
| --- | --- |
| The freshness probe warned at 20 hours and reported stale at 24 hours. Both checks exited 1 and the configured failure route pointed to the alert unit. | Captured another encrypted set and verified its newer cutoff off-host. The freshness rerun reported healthy and exited 0. |
| The first Stars review used an incorrect bot identity. The command failed with unresolved history and replay stayed blocked. | Repeated review with the expected bot identity. History verified, the new charge settled once, and a second review verified the same receipt. |
| The working restore copy lacked one archive. | Validation flagged the gap and disabled the File Reference. The fixture kept it unavailable at cutover. Recovery on the test deployment requires a separately verified replacement before reopening that file. |
| A recovered notification received Telegram throttling. | Kept the job pending until its retry time, replayed due work and confirmed one successful send and an empty queue. |
| The cached validation image lacked the current reconciliation command. A clean build could not reach Debian's package mirror. | Rebuilt the local test image with the current tracked application source on the cached dependency image. The five Ticket 09 Vitest scenarios passed with Kiri. |

[Timed recovery runbook](../OPERATIONS.md#rehearse-a-timed-disaster-recovery)
