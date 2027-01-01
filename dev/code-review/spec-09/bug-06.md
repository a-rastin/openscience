# Bug-06: Valid ZIP archives can be rejected

Location: orders/documents.py, lines 451–457

```python
mode = entry.external_attr >> 16

if mode and not (
    stat.S_ISREG(mode) or stat.S_ISDIR(mode)
):
    raise DeliveryArchiveError("invalid_archive")
```

Some ZIP producers store permission bits without Unix file-type bits.

I reproduced this issue locally using the PR's actual archive validation function.

ZIP entry mode	Result
0o600 — Python's default writestr() metadata	❌ Rejected
0o100644 — Explicit regular file	✅ Accepted

The archive contents were otherwise identical.

## Recommended fix

```python
mode = entry.external_attr >> 16
file_type = stat.S_IFMT(mode)

if file_type not in (0, stat.S_IFREG, stat.S_IFDIR):
    raise DeliveryArchiveError("invalid_archive")
```

Continue rejecting symbolic links and special files.
