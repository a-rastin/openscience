# Documents

## Private uploads validate bytes before storage and quarantine rejected content

**Id:** 17ac85be-2892-4c1c-b7f4-a294a4564233
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-01 acceptance criteria; commits d847b0f, b0e007a, a0325ba
**Revisit when:** upload validation moves to a shared scanner or quarantined content gains a review workflow

`register_telegram_document` downloads the actual bytes and enforces the 20,000,000-byte limit on the downloaded content, not only the Telegram-reported size, then checks the content kind against the declared file name and MIME type. Executable signatures, mismatched types, malformed Office archives and non-text binary content are rejected with `invalid_document`; unsafe or malformed bytes are written to a separate quarantine root outside the private document root, and rejected uploads never create a `FileReference` or become downloadable. Accepted bytes are written to a temporary file under the private root, flushed and atomically replaced, then read back and verified for size and checksum before the `FileReference` is created. Paths are never returned in responses.

**Reason:** Telegram size and type metadata can be omitted or understated, so trusting them would let oversized or disguised files through; validating the bytes themselves enforces the limit and expected format. Quarantining rejected content keeps it out of normal storage and download paths without deleting evidence, while read-back verification ensures a successful reference always points to the exact accepted bytes outside the web root.

**Rejected alternative:** rely on Telegram's declared size and MIME type, delete rejected uploads instead of quarantining them, or create the reference before verifying the stored bytes. Rejected because metadata can be missing or false, deleting unsafe content would discard review evidence the spec asks to quarantine, and writing the reference first could expose a missing or corrupted file as available.

## Retries use a deterministic private key and leave storage failures retryable

**Id:** b9aeee8c-1b31-459b-8982-41c70eeb422a
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-01 acceptance criteria; commits b83aaa9, 49380ce, f02c8a1
**Revisit when:** private document references no longer derive from retry keys or storage failures gain a separate durable queue

The private document reference is a salted HMAC of the owning Order, purpose, version, optional Revision and retry key, so replaying the same submission after a database rollback replaces the same private file instead of creating a duplicate. A storage write or verification failure raises `DocumentStorageError`, which propagates as a retryable temporary failure and leaves no `FileReference`, no committed intake answer and no mutation-retry record; replaying the same update and retry key after storage recovers creates one document and advances intake once.

**Reason:** a retry after a failed transaction must not duplicate files, references or intake progress. Raising a storage error distinct from validation errors keeps the update inbox entry unfinished so the same submission can be retried, while deterministic reference derivation makes that retry safe to repeat.

**Rejected alternative:** generate a random private reference per attempt or treat storage failures as ordinary validation errors. A random reference would leave orphaned files on retry and risk duplicate documents, and completing the update as a validation failure would consume the retry key and force the Customer to resubmit instead of letting the same request recover.
