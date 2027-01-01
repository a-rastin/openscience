# Spec-09 / Bug-06: Valid ZIP archives can be rejected

[Bug-06](../code-review/spec-09/bug-06.md) · [Spec-09](../specs/spec-09.md)

**Status:** fixed

## What changed

- Delivery archive validation took any nonzero entry mode as needing regular-file or directory type bits, so ZIP producers that store only Unix permission bits (for example `0o600` from Python's default `writestr()`) caused otherwise valid archives to fail with `invalid_archive`. Validation now inspects the file-type field with `stat.S_IFMT` and accepts mode `0` or regular-file/directory types, while still rejecting symbolic links and special files. (`orders/documents.py`)
- Added a regression covering permission-only and explicit regular-file modes accepted with stored checksum and size, plus rejection of symbolic-link and special-file entries with no archive or version change. (`tests/tdd/spec09-bug06-test01.py`)

## Test evidence

- `tests/tdd/spec09-bug06-test01.py` — A delivery archive whose entries use mode `0o600` or `0o100644` is accepted and stored with matching checksum and size, while archives containing symlink (`0o120777`) or special-file (`0o010644`) entries are rejected with `invalid_archive` without advancing the Order version or creating a FileReference.

Targeted run: `python -m pytest -q tests/tdd/spec09-bug06-test01.py` passed (1 test). Full pytest suite: 176 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing test `31092e5`; passing fix `85f78c8`.

## Files and areas touched

- `orders/documents.py`: check ZIP entry file-type bits separately from permission bits.
- `tests/tdd/spec09-bug06-test01.py`: permission-only archive acceptance and special-entry rejection coverage.
- `changelog.md`, `dev/progress-tracker/spec-09-bug-06.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
