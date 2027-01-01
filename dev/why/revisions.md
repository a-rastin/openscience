# Revisions

## Revision eligibility uses one Solar Hijri month from the first confirmed original delivery

**Id:** d4a85984-6180-4c11-8e8b-03763135fffe
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-10 implementation decisions and proof; ticket-01 acceptance criteria; commits 07ed244, 40b9858
**Revisit when:** the free Revision window changes calendar or duration, or delivery confirmation no longer exposes a Telegram timestamp

`submit_revision` requires a delivered Order with `first_confirmed_original_delivery` and computes the free cutoff by adding one Solar Hijri month to that earliest confirmed original `DeliverySend.sent_at` at the same Tehran wall time, clamping the day to the last valid day of the target month. The cutoff instant is inclusive; submissions at or before it claim the free entitlement and submissions later than it require the offering fee. Readiness, payment, staff copies, opening the archive and redelivery do not move the start because eligibility reads only the first confirmed original Telegram delivery time.

**Reason:** the free month is defined in the Solar Hijri calendar at Tehran wall time and starts at actual confirmed original delivery, so fixed thirty-day arithmetic would misclassify requests near the cutoff and any other anchor would let a non-delivery event shift or reset the month. Storing UTC instants while calculating the calendar boundary in Tehran local time keeps comparisons exact across DST-free local times and vary-length Solar Hijri months.

**Rejected alternative:** use elapsed thirty-day arithmetic, a Gregorian month, or start the month at readiness, payment, staff mirror or first download. Thirty-day arithmetic misclassifies the cutoff day; a Gregorian month does not match the Solar Hijri calendar rule; and readiness, payment or copying can occur before the Customer receives the original ZIP.

## One open Revision and one free claim are enforced by database constraints

**Id:** 5eafb44b-ba08-461d-8f12-f8ac29219734
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-10 implementation decisions and proof; ticket-01 acceptance criteria; commits 40b9858, 5706773
**Revisit when:** multiple open Revisions become allowed, or entitlement history moves to a separate model

`Revision` has partial unique constraints for one open Revision per Order (`awaiting_fee`, `awaiting_confirmation`, `confirmed`) and one free claim per Order (`eligibility="free"` or `fee=0`). `submit_revision` locks the Order and checks the same rules before creating one Revision that stores the eligibility decision, fee, status, submission time and version 1; concurrent submissions under different retry keys therefore commit one open Revision and at most one free claim, while a second request is blocked even while the first awaits payment. Identical retry keys replay the stored result once and changed input under the same key conflicts.

**Reason:** eligibility is a per-Order entitlement that races can reach through concurrent submissions and retries, so the database must enforce the invariant even if two requests pass service-level checks. Including `awaiting_fee` in the open statuses prevents a Customer from opening additional requests while a paid request awaits payment, and allowing a paid Revision after a free one keeps the original free claim spent without permitting another free month.

**Rejected alternative:** rely only on the Order lock or application queries to reject duplicate open or free Revisions, exclude `awaiting_fee` from the open statuses, or store the free claim outside `Revision`. Service-only checks can drift under future call paths and races, allowing a paid request while an unpaid one is open would bypass the single-open-request rule, and a separate claim table would duplicate the eligibility state already stored on the first Revision.

## Revision amendments append versions under the same Revision until confirmation

**Id:** 5e04177e-bfac-4972-b1dd-b7502ca43f33
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-10 implementation decisions; ticket-03 acceptance criteria; commits a750b21, f60c751, 25583c6
**Revisit when:** Manager confirmation delivery or the one-open-Revision rule changes, or prior versions no longer need review

`amend_revision` locks the Order and its open Revision, requires the caller's expected version to match the current version, and rejects confirmed or delivered Revisions with `revision_locked`. Each accepted amendment increments `Revision.version`, stores a `RevisionVersion` snapshot with its own submission time, and replaces the Revision's current text or document reference while leaving the original `submitted_at`, eligibility, free claim, fee, status and payment settlement untouched. Prompt replies bind the Revision and version so a stale prompt cannot amend newer content, and competing amendments return `revision_version_conflict` with the latest Revision.

**Reason:** the Manager must confirm the latest version, and every accepted version must remain reviewable under the same Revision, while entitlement and payment belong to the original submission and must not be duplicated by editing content. Requiring the expected version and row locks keeps a losing writer from overwriting content the Manager has never seen.

**Rejected alternative:** overwrite the current request in place, create a replacement Revision per amendment, or accept the latest write without a version check. Overwriting loses the version history the Manager needs for review; a replacement Revision would collide with the single open Revision constraint and create a second entitlement or fee; last-write-wins races can lock content the Manager never reviewed.
