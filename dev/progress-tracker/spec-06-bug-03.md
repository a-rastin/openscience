# Spec-06 / Bug-03: File release can select an unrelated document

[Bug-03](../code-review/spec-06/bug-03.md) · [Spec-06](../specs/spec-06.md)

**Status:** fixed

## What changed

- Final Payment settlement fell back to the newest available Order file when no delivery archive was available, so an unrelated source or comments document could be queued for release, and the outbox worker did not enforce document purpose. Final Payment checkout now requires an available explicit delivery archive (`archive`, `delivery` or `delivery_archive`) and refuses checkout with `ReleaseTargetMissing` mapped to 409 `checkout_unavailable` when none exists. (`payments/services.py`, `orders/models.py`, `access/views.py`)
- `PaymentAttempt.release_document_reference` and `PaymentAttempt.release_version` bind an installment attempt to the delivery archive and Order version selected at checkout, added in migration `0012_paymentattempt_release_document_reference_and_more`. Settlement preserves a received payment when the bound archive becomes unavailable or the Order version changes, queuing the `file_release` work with `release_archive_unavailable` or `release_version_changed` instead of selecting another file. (`payments/models.py`, `payments/services.py`, `payments/migrations/0012_paymentattempt_release_document_reference_and_more.py`)
- The outbox worker now retries a file release when the bound archive is unavailable and skips foreign or wrong-purpose documents, instead of terminally skipping the obligation. (`outbox/worker.py`)
- Added checkout binding and missing-target refusal plus archive-loss and worker retry regressions. (`tests/tdd/spec06-bug03-test01.py`, `tests/tdd/spec06-bug03-test02.py`)

## Test evidence

- `tests/tdd/spec06-bug03-test01.py` — Final Payment checkout refuses an Order with only unavailable, comments and source files without creating an attempt, reservation or state change, then binds the attempt to an available delivery archive and the Order version once one exists.
- `tests/tdd/spec06-bug03-test02.py` — A bound archive becoming unavailable after approval preserves the received payment, marks the `file_release` work `release_archive_unavailable` without substituting a newer archive, defers the worker instead of sending a file, and recovers to completion when the archive becomes available again.

Targeted pytest run: `2 passed`. Implementation history includes failing-test commit `d738691` and passing-fix commit `cb2d1a4`.

## Files and areas touched

- `payments/models.py`, `payments/services.py`, `payments/migrations/0012_paymentattempt_release_document_reference_and_more.py`: bind Final Payment attempts to a delivery archive and version, refuse missing targets, preserve received payment when the target changes or disappears.
- `orders/models.py`: shared delivery archive purposes.
- `outbox/worker.py`: retry unavailable bound archives and skip foreign or wrong-purpose documents.
- `access/views.py`: map `ReleaseTargetMissing` to 409 `checkout_unavailable`.
- `tests/tdd/spec06-bug03-test01.py`, `tests/tdd/spec06-bug03-test02.py`: checkout and recovery regressions.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-06-bug-03.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
