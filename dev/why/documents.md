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

## Document mirrors are separate durable copies of validated bytes

**Id:** cefad2d5-bfc6-44bf-9163-ba05ec661392
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-02 acceptance criteria; commits bdf2cb6, 29e6590, b992387, db2c0d5
**Revisit when:** mirror delivery is folded into Customer release work or channel copies are replaced by a shared reference store

Each available document commits its own `document_mirror` outbox obligation and `DocumentMirror` row in the registration transaction, keyed by the private document reference, rather than reusing Customer release work or sending inline. The worker rechecks Order ownership, document availability, target and payload versions, private-root containment, size and checksum, then sends the exact validated bytes to the configured staff-only channel through a multipart upload with only version and purpose in the caption, recording the channel and message ID once. Exhausted work stays on the same obligation, and an authorized audited Manager retry resets and re-arms that work rather than creating a new copy.

**Reason:** the staff channel copy must be independent of Customer delivery, payment and Revision eligibility, must survive queue loss through the existing durable outbox, and must never expose identifying or private metadata. Sending the stored validated bytes instead of a Telegram file reference guarantees the channel receives exactly the accepted content even if the original reference or upload path is unavailable, and re-arming the same work preserves one-copy-per-document idempotency across retries. Rechecking availability and version before sending ensures quarantined, withdrawn or superseded content produces no outgoing bytes and visible failure cannot block fulfillment.

**Rejected alternative:** send the mirror inline during upload, reuse Customer `file_release` work, forward the Telegram `file_id`, or create a fresh outbox entry on Manager retry. Inline sending would tie intake to Telegram availability and could leak a copy before the upload transaction commits; reusing release work would couple mirror failure to delivery and Revision eligibility; forwarding `file_id` would bypass the verified private bytes and could point at content not stored by this service; a fresh retry entry would risk duplicate channel copies and lose the original attempt history.

## Delivery archives validate and quarantine before private storage under the Order lock

**Id:** c5007c70-00f6-4de0-9c52-989d0cac411c
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-03 acceptance criteria; commits 2eb649d, ad6fba0, ef79fe6, c6a5b76, 2986332, 77654f5, 1beb0d1
**Revisit when:** archive validation moves to a shared scanner or archive versioning no longer advances the Order version

A Manager delivery archive is accepted only for an accepted Order or a confirmed Revision version, enforces the 50,000,000-byte limit on actual bytes, bounds decompressed expansion while streaming each entry, and rejects absolute or parent paths, links, duplicate names, encrypted or unreadable entries, disguised ZIPs and misleading extensions; unsafe bytes are quarantined outside the private root and never executed or rendered. Every offering requires a main PDF and editable DOCX, and both proposal offerings, proposal editing, thesis writing and thesis editing also require a separate PDF and HTML slide pair that cannot reuse the main PDF. Registration holds the Order row lock, checks for an existing archive on the target version, derives the private key and retry replay from the Manager correlation key, stores and verifies the original bytes, and commits the `FileReference`, one pending `document_mirror` outbox obligation, `DocumentMirror` and a redacted `ManagerAction` in one transaction while advancing the Order version so a revised archive keeps its own version and Revision link.

**Reason:** archive contents are untrusted input supplied through the dashboard, so checking entry metadata and file signatures before writing normal private storage avoids traversal, link, duplicate-entry and disguised-file attacks while keeping rejected evidence in quarantine. Checking format completeness per offering prevents incomplete deliveries from becoming available, and serializing uploads under the Order lock keeps the one-archive-per-version rule, audit entry and mirror obligation in the same transaction as the version change so identical retries replay the original and competing replacements cannot change bytes or schedule another copy.

**Rejected alternative:** trust ZIP extensions or headers, store before validating, or enforce archive uniqueness only with a conditional database unique constraint on the Order version. Extension and header checks can miss disguised or malformed content and expansion bombs; storing first could expose unverified bytes; the conditional constraint was added and then removed because the Order row lock already serializes competing uploads and the version advance makes the lock the single guard for uniqueness, retries and side effects.

## Original readiness and settlement bind to the original archive

**Id:** a5aa228b-1130-41cf-b5d4-9d774af55a4c
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-04 acceptance criteria; commits 48231c2, 9ab4e61, 74c5581
**Revisit when:** revised archives gain their own settlement and delivery lifecycle, or readiness no longer leaves the Order version unchanged

`mark_order_ready` transitions an accepted Order with an available original (`revision` null) delivery archive to `ready_for_final_payment` without changing the Order version and commits the transition, one required Persian `notification:order_ready:<reference>` obligation and a redacted `mark_order_ready` `ManagerAction` in one row-locked transaction. Final Payment checkout and settlement release checks select only available original archives (`revision` null), so release work stays bound to the registered archive reference and Order version, and revised archives cannot reopen Final Payment, queue another readiness notice or create another Referral Reward. The readiness notice is committed regardless of the `optional_notifications_enabled` setting.

**Reason:** original files are the basis for first delivery and their settlement is bound to the accepted Order version, while revised archives belong to confirmed Revisions handled by Spec-10. Restricting readiness and settlement to original archives keeps a later revision upload from reopening a settled payment path or duplicating notice and reward effects, and committing the transition, notice and audit together ensures an enqueue failure leaves the Order accepted while outbox retry recovers a Telegram outage. The readiness notice tells the Customer that Final Payment is available, so it must remain required even when optional notifications are disabled.

**Rejected alternative:** let readiness or Final Payment select the newest available archive including revised archives, or queue the readiness notice only when optional notifications are enabled. A revised archive would reopen a settled Order's payment and delivery path and detach release from the version paid for; suppressing the notice would leave the Customer unable to know that Final Payment is available when optional notifications are off.

## Paid delivery shares one seam and starts Revision eligibility from Telegram time

**Id:** 85aa5b24-7052-4879-89c4-f9031a0655de
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-05 acceptance criteria; commits 5c7f99f, 1f06500, a73c5ef, a39fa74
**Revisit when:** revised archives gain their own delivery lifecycle, or Telegram delivery confirmation no longer exposes a provider timestamp

Both automatic `file_release` work and Customer `retrieve_order_archive` call `deliver_order_archive` under an Order row lock. It verifies the Order version, owning Customer, paid Final Payment obligation, delivery-archive purpose, retention, private-root path, size, SHA-256 checksum and fresh public-channel membership before uploading the exact verified bytes to the owning Customer in private chat. A confirmed response creates one `DeliverySend` with the recipient, Telegram message ID and Telegram-provided UTC timestamp, marks the Order delivered and exposes `first_confirmed_original_delivery`; definite Telegram failures stay pending without evidence, departure waits for membership, and retrieval reuses the existing queued release work keyed to that Order and document.

**Reason:** routing both paths through one seam keeps the same authorization, byte verification, membership and evidence rules regardless of who initiates delivery. Reusing the queued release row and its Order lock makes concurrent retrieval and worker dispatch serialize, so a paid archive cannot be sent twice; recording evidence only on Telegram confirmation and taking `sent_at` from Telegram's timestamp keeps the start of Revision eligibility tied to the confirmed send rather than worker clock skew, while pending retry and membership waiting keep paid work recoverable without fabricating delivery evidence. Sending stored bytes instead of a Telegram file reference prevents retained-file substitution or deletion from changing what the Customer receives.

**Rejected alternative:** add a separate retrieval send path, derive `sent_at` from the worker clock, forward a Telegram `file_id`, or mark delivery before confirmation. A separate path could race the queued worker and duplicate the send; worker time can misstate eligibility and disagrees with the provider's confirmation instant; forwarding a `file_id` bypasses checked private bytes and retention; marking delivery before confirmation claims delivery for sends that failed or remained uncertain.

## Uncertain delivery attempts require a controlled resend or redelivery

**Id:** 16ad0c56-8fd8-4cc2-969d-d6732feebb01
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-06 acceptance criteria; commits d0e794e, 64dbe2c, d79541a, d9df1b1
**Revisit when:** Telegram exposes a delivery status lookup for document messages, or paid release work gains automatic reconciliation for uncertain sends

Every paid archive delivery write records one `DeliveryAttempt` with the Order, archive, work, version, recipient, kind (`initial`, `resend` or `redelivery`) and status. An ambiguous or malformed Telegram response records an `uncertain` attempt with no message ID or timestamp and leaves the `file_release` work uncertain, the Order `paid_awaiting_delivery`, and no `DeliverySend` or Revision start; a recovered in-flight attempt is turned into an uncertain attempt rather than completed. Replaying recovered work, automatic release dispatch and ordinary Customer retrieval send nothing while an attempt is unresolved, and retrieval raises pending. Managers see the uncertainty and duplicate-message warning in read-only attempt views and perform a controlled resend through a permission-checked, locked action tied to a unique correlation key that repeats the release checks, records one confirming attempt linked to the uncertain source, writes a redacted `resend_delivery_attempt` audit entry and completes the work. Once an original delivery is confirmed, Customer retrieval sends a fresh `redelivery` attempt through the same release checks. Revision eligibility remains the earliest confirmed original `DeliverySend` by Telegram timestamp, so later resends, redeliveries or confirmed revised-version sends cannot move it.

**Reason:** an ambiguous response does not show whether Telegram delivered the file, so automatic retry or ordinary retrieval could send a duplicate physical document, while recording each attempt preserves both the uncertainty and the later confirmation. Requiring a Manager decision after fresh release checks keeps delivery recoverable without guessing, and the audit trail makes duplicate risk explicit. Anchoring eligibility to the first confirmed original Telegram timestamp prevents later recovery sends and revised archives from restarting or overwriting the Revision window.

**Rejected alternative:** automatically retry uncertain releases, treat a recovered in-flight attempt as delivered, let Customer retrieval resend an uncertain attempt, or derive Revision eligibility from the most recent send. Automatic retry can deliver the archive twice, assuming success or failure discards evidence of one outcome, retrieval would bypass the Manager's duplicate-risk decision, and latest-send eligibility would let a later resend or revised version move the original delivery start.

## Retention review never expires access and deletion records survive restore

**Id:** fcee9b2b-0b61-4fc0-bcca-b30f0e6093ce
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-09 implementation decisions; ticket-07 acceptance criteria; commits 7df69c2, 2df2da0, 1b7a186, 13179cf, 2cce786
**Revisit when:** retention policy gains automatic expiry, or isolated restore no longer replays exported deletion records before reads and dispatch

Periodic `RetentionReview` snapshots list every retained original and revised version with its channel-copy status and never change access or file availability on their own, even after the free Revision month. Authorized deletion commits a durable `DocumentDeletion`, blocks the `FileReference`, cancels queued mirror and release work, creates cleanup tasks for private bytes and known channel copies, and writes a redacted audit entry in one row-locked transaction; repeating deletion reuses the record and completed tasks. Private-byte removal and Telegram `deleteMessage` outcomes stay `pending` or `unresolved` with evidence until verified removed, are retried without claiming success, and track a channel copy confirmed by an already in-flight worker. Restore exports deletion records with their known channel copies, reapplies them before enabling reads or dispatch, and reports recovery issues while leaving unrelated retained documents retrievable.

**Reason:** retention is a review obligation rather than an expiry timer, so access changes only through explicit authorized deletion with an audit trail. Committing the deletion record, access denial, work cancellation and cleanup tasks together keeps deleted bytes or queued workers from reviving access after a crash or restore; persisting each cleanup target makes partial storage or Telegram failures visible and retryable instead of silently reporting removal, and recording in-flight channel copies closes the race between upload success and deletion. Reapplying exported records closes the window where restoring a pre-deletion snapshot would restore bytes and open access before dispatch resumes.

**Rejected alternative:** expire or block retained documents during review, treat the missing private file as the deletion source of truth, make deletion best-effort without durable cleanup tasks, or assume deleting channel messages removes copies from recipient devices. Automatic expiry would remove access retention deliberately preserves; relying on file absence would lose the audit record and let restored or still-queued work reopen access; best-effort cleanup would hide failed or unverified removals; and recipient devices retain downloaded copies regardless of channel deletion.
