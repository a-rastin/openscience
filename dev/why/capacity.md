# Capacity

## Transfers stream through a bounded admission gate

**Id:** e03fa89f-6cd1-4dd4-a425-55acafe59e6e
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-12 implementation decisions; ticket-05 acceptance criteria; commits 5f18077, a1b6b3c, e263038, 0feaf11, 0b8537e, c77c9a8
**Revisit when:** transfer staging moves out of shared temporary storage, Telegram changes file transfer limits, or the deployed capacity limits change

Customer uploads, delivery archives and document mirrors stream through one `TransferGate` in `orders/transfers.py` configured by `TRANSFER_MAX_CONCURRENCY` (default 2), `TRANSFER_MAX_IN_FLIGHT_BYTES` (default 64 MiB), `TRANSFER_MIN_FREE_BYTES` (default 256 MiB) and `TRANSFER_TEMP_ROOT`. Before admitting a transfer the gate checks free temporary space and reserved in-flight bytes; staged temporary files are deleted on success, failure or interruption, and the same gate bounds Telegram downloads, outgoing archive and mirror sends, archive uploads and mirror registration. Admission rejection leaves no available partial file and becomes a retryable failure (`insufficient_temporary_space` or unavailable document); adapters without streaming methods keep their byte-array fallback.

**Reason:** Telegram uploads and outgoing delivery ZIPs can be many megabytes, so buffering whole files per concurrent transfer could exhaust constrained memory or temporary disk before validation completes. Rejecting work up front prevents partial files and unsafe memory growth, streaming keeps memory bounded to buffers rather than whole files, and making the limits configurable lets deployment capacity be tuned from measured values while the poller and workers enforce the same behavior.

**Rejected alternative:** keep buffering complete files in memory and accept unbounded concurrent transfers. Rejected because spec-12 requires streaming, temporary-disk checks and concurrency bounded by memory, disk and Telegram limits; concurrent 20 MB uploads and 50 MB outgoing ZIPs could exhaust memory or disk before validation or cleanup ran.
