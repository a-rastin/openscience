# Spec-09 / Bug-05: Retained original archives can become inaccessible after revisions

[Bug-05](../code-review/spec-09/bug-05.md) · [Spec-09](../specs/spec-09.md)

**Status:** fixed

## What changed

- Customer retrieval compared the Order version with the requested archive version, so after a revised archive raised the Order version, a retained and previously delivered original archive failed with `target_version_changed`. `_validate_release_locked` now has a `historical` mode used by redelivery and controlled resend that permits archives up to the current Order version whose version matches the requested historical version or the Order version, while initial delivery still requires the exact target version and all ownership, paid Final Payment, eligibility, membership, private-path, checksum and deletion checks remain enforced. (`orders/delivery.py`)
- Customer retrieval now passes the archive's own version instead of the current Order version, and Order detail offers every available delivery archive ordered by version and ID so retained originals remain reachable beside revised versions. (`orders/delivery.py`, `orders/services.py`)
- Added a regression covering initial original delivery, revised archive registration, both retrieval actions in Order detail, historical redelivery of the original bytes, foreign-customer not-found, membership waiting, tamper rejection and deleted-archive rejection. (`tests/tdd/spec09-bug05-test01.py`)

## Test evidence

- `tests/tdd/spec09-bug05-test01.py` — After a revision raises the Order version from 5 to 6, Order detail lists both the original and revised archive retrieval actions, the owning Customer redelivers the original bytes, and foreign ownership, membership loss, tampered bytes and deletion still reject retrieval.

Targeted run: `python -m pytest -q tests/tdd/spec09-bug05-test01.py` passed (1 test). Full pytest suite: 175 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing tests `71d44d6`, `9f6f222`; passing fix `6523d50`.

## Files and areas touched

- `orders/delivery.py`: allow historical archive validation for redelivery and resend, and pass the archive version from retrieval.
- `orders/services.py`: list every available delivery archive in Order detail.
- `tests/tdd/spec09-bug05-test01.py`: retained archive redelivery and access-control coverage.
- `changelog.md`, `dev/progress-tracker/spec-09-bug-05.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
