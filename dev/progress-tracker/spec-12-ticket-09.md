# Spec 12 / Ticket 09 · Rehearse disaster recovery

[Ticket 09](../tickets/spec-12/ticket-09.md) · [Spec 12](../specs/spec-12.md) · [Timed recovery runbook](../../OPERATIONS.md#rehearse-a-timed-disaster-recovery) · [Redacted rehearsal evidence](../recovery-drill-evidence.md)

**Status:** implemented and verified in the isolated fixture

## Rehearsal results

- The fixture recorded an independent baseline outside the disposable source, captured and verified a coordinated encrypted backup, then authorized a deletion and settled a 75-Star top-up after the verified cutoff. It simulated VPS loss by removing the source database and document storage. The restore used fresh storage, a separately held key and a working copy with a second file deliberately removed.
- Validation kept normal writes, polling and outbound work paused. It enforced the deletion, verified the intact archive hash, flagged the unavailable file, and matched the Quote splits and 25-Star Wallet baseline. Reconciliation blocked premature replay, posted the top-up once for a 100-Star Wallet ledger total, preserved the completed refund and held the unresolved refund at one total send attempt.
- One receiver progressed after reconciliation and a throttled notification completed on retry. The owning member retrieved the intact paid archive. Another Customer received a 404 and the deleted archive request received a 409, with zero file sends for either denied request.
- The freshness probe warned at 20 hours and reported stale at 24 hours, exiting 1 both times. After a new encrypted backup verified, it reported healthy and exited 0. The fixture checked the systemd `OnFailure` and alert logging configuration in the unit files.

| Measure | Observed | Target |
| --- | ---: | --- |
| Recovery point age at the incident | 4.271 seconds | Met the 24-hour target |
| Outage from incident to verified resumption | 50.542 seconds | Met the 24-hour target |
| Recovery work from start to verified resumption | 49.764 seconds | |
| Missing business records after reconciliation | 0 of 42 compared | |
| Unavailable files after reconciliation | 1 injected gap | |

The authorized deletion was excluded from involuntary loss. The evidence record includes the failed Stars identity check, its corrected rerun and the recovery actions for the other injected failures. [Redacted rehearsal evidence](../recovery-drill-evidence.md)

## Test evidence

| Scenario | Verified behavior | Red → green |
| --- | --- | --- |
| [01 · Unresolved refund](../../tests/tdd/spec12-ticket09-test01.test.ts) | Evidence fails the drill if the unresolved refund send count increases. | `3dc4929` → `bffbca1` |
| [02 · Recovery measurements](../../tests/tdd/spec12-ticket09-test02.test.ts) | The evidence compares cutoff age and outage against separate targets and counts missing records and files independently. | `02c87f3` → `21d11a4` |
| [03 · Isolated restore](../../tests/tdd/spec12-ticket09-test03.test.ts) | The restored environment stays paused while validation enforces deletion, matches an intact archive hash, flags the injected gap and checks Quote splits and Wallet totals. | `33a8673` → `240df1b` |
| [04 · Verified resumption](../../tests/tdd/spec12-ticket09-test04.test.ts) | Reconciliation settles the charge once and preserves refund outcomes. One receiver resumes, drains the retry and enforces ownership and deletion on archive retrieval. | `b304061` → `4fa6058` |
| [05 · Cutover and freshness](../../tests/tdd/spec12-ticket09-test05.test.ts) | Evidence fails when cutover or a healthy freshness rerun is missing, even when both time targets are met. | `548f170` → `c1ba211` |

All five Vitest scenarios passed together with Kiri, PostgreSQL 17 and Valkey. When Debian’s package mirror was unreachable, the validation image was rebuilt with the current tracked application source on cached dependency layers.

The fixture exercised the backup receiver and encrypted recovery set through a local SSH adapter and simulated Telegram with a loopback adapter. Launch still requires a rehearsal with disposable deployment resources to verify remote-host transport, live Telegram and alert delivery to the operator. Review any unresolved file gaps before launch. [Launch checklist](../../LAUNCH_CHECKLIST.md#disaster-recovery)
