# Spec-12 / Ticket-03: Exercise launch workflows

[Ticket-03](../tickets/spec-12/ticket-03.md) · [Spec-12](../specs/spec-12.md)

**Status:** implemented

## What changed

- `python manage.py launch_workflows` runs the isolated launch workflows from `openscience/launch_workflows.py`, printing `PASS` or `FAIL`, the deployment version, outcome and redacted evidence for each scenario and exiting non-zero until every selected check passes. `--check` repeats one or more named scenarios, `--version` records the deployment version, and `--evidence` writes the same redacted report to a file. (`access/management/commands/launch_workflows.py`, `openscience/launch_workflows.py`)
- Workflows refuse immediately with a `FAIL isolation` check before creating any Customer, Order or Telegram call when `OPENSCIENCE_ENV` is not `test`, a production Compose project is selected, or public and private channel IDs are missing or identical. (`openscience/launch_workflows.py`)
- `mixed_decline_refund` declines an Order with a 425-Star Deposit funded by 100 restricted Wallet credits and 325 Stars, then verifies the original Wallet credit scope and 100 available credits are restored, exactly one 325-Star external refund completes, refund portions total 425 with the Deposit marked refunded, no fulfillment work exists, and the Customer sees the refund in Order detail. (`openscience/launch_workflows.py`)
- `paid_delivery_membership` verifies readiness alone queues no file release or send, settles Final Payment, removes public-channel membership before release to confirm the work waits, retrieval is blocked and no delivery timestamp is recorded, then rejoins to verify the owning Customer receives the exact ZIP bytes and the first confirmed original send starts the free Revision month. (`openscience/launch_workflows.py`)
- `free_revision_delivery` submits a timely free Revision, confirms it through the Manager dashboard with a deadline exactly 96 hours after confirmation mirrored onto the Order, registers and delivers the revised archive under the same Order without another Final Payment obligation or attempt, and preserves the original delivery. (`openscience/launch_workflows.py`)
- Evidence redacts environment secrets, channel IDs, generated Manager and Customer details, Order identifiers, payment payloads, charge IDs, Revision text and synthetic document contents; failed checks include a corrective action for rerunning only the affected check. `DEPLOYMENT_VERSION` is exposed through Django settings, Compose and both environment templates. (`openscience/launch_workflows.py`, `openscience/settings.py`, `compose.yaml`, `deploy/test.env.example`, `deploy/production.env.example`)
- `LAUNCH_CHECKLIST.md` and the deployment guide document the preflight prerequisite, isolated-deployment stop rule, the three scenarios, deployment-versioned redacted evidence, failure recording and selective rerun. (`LAUNCH_CHECKLIST.md`, `DEPLOYMENT.md`)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Paid Customer leaving before ZIP release](../../tests/tdd/spec12-ticket03-test01.test.ts), [`test01.py`](../../tests/tdd/spec12-ticket03-test01.py) | Readiness releases no ZIP, Final Payment settles, membership loss blocks access with no delivery timestamp, rejoin delivers correct ZIP bytes to the owning Customer, the first send starts the free Revision month, and evidence omits secrets, Customer details and document markers. | `b442ee2` → `c0ccde1` |
| [Declined mixed Deposit refund](../../tests/tdd/spec12-ticket03-test02.test.ts), [`test02.py`](../../tests/tdd/spec12-ticket03-test02.py) | Dashboard decline restores 100 restricted Wallet credits with their original scope, completes one 325-Star external refund for a 425-Star total, leaves the Final Payment unpaid with no fulfillment work, and redacts payment and Customer details. | `27d3b71` → `0b40ff2` |
| [Free Revision confirmation and revised delivery](../../tests/tdd/spec12-ticket03-test03.test.ts), [`test03.py`](../../tests/tdd/spec12-ticket03-test03.py) | A timely free Revision is confirmed via the dashboard with a 96-hour deadline, revised files deliver under the same Order without another Final Payment, original delivery is preserved, and evidence contains no document contents or personal details. | `f878cce` → `8fd41d7` |
| [Production stop, failure recording and selective rerun](../../tests/tdd/spec12-ticket03-test04.test.ts), [`test04.py`](../../tests/tdd/spec12-ticket03-test04.py) | Production selection stops before creating any Customer, Order or Telegram call, a simulated Telegram failure records a failed check with a rerun action and redacted evidence file, and rerunning the affected check passes. | `976c537` → `65aa901` |
| [Checklist and deployment guide coverage](../../tests/tdd/spec12-ticket03-test05.test.ts), [`test05.py`](../../tests/tdd/spec12-ticket03-test05.py) | `LAUNCH_CHECKLIST.md` and `DEPLOYMENT.md` cover the isolated deployment, preflight, scenario names, deployment version, redacted evidence, production stop, failure rerun, and `DEPLOYMENT_VERSION` configuration. | `cc9e5fe` → `94f1e2c` |

- `pytest -q tests/tdd/spec12-ticket03-test0{1,2,3,4,5}.py` passed (5 tests).
- `pytest -q tests/tdd/spec12-ticket02-test0{1,2,3,4,5,6,7,8}.py` passed (8 tests).
- `python manage.py check --settings=openscience.test_settings` passed with no issues.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no migration drift.
- The PostgreSQL Vitest scenarios could not run locally because Docker is unavailable in this environment.
