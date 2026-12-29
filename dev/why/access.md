# Access

## Payment evidence and refunds bypass the membership gate

**Id:** 7742cacd-47ca-4a21-978e-f3f0ac0c53f6
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-01 implementation decisions; ticket-02 acceptance criteria; commits ef0cdae..48bf5bd
**Revisit when:** payment evidence or refund handling moves out of the private update endpoint, or membership policy changes

The private update endpoint checks public channel membership for Customer interactions except updates with `kind` `successful_payment` or `refund_request`, which are accepted without a membership check.

**Reason:** membership governs the next Customer action and file release, not money already in motion. Membership loss must not discard incoming payment evidence or block pending refunds, so those routes keep working while access is denied or a membership check is unavailable.

**Rejected alternative:** apply the membership gate uniformly to every update. Rejected because it would drop payment evidence and strand refunds when a Customer leaves after paying.

## `/paysupport` answered in the bot from configured contacts

**Id:** 57e46ba1-9d8d-4b15-88c4-7e25f64840be
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-01 implementation decisions; ticket-02 acceptance criteria; commit 6ad0b7d
**Revisit when:** support contacts move to shared backend configuration or payment help needs protected context to answer

The aiogram message handler answers `/paysupport` directly with the Telegram and email contacts from environment configuration, before forwarding anything to the private backend.

**Reason:** payment help must stay reachable from the access prompt during membership denial or a check timeout, and the reply must reveal no Order or payment details. Answering locally keeps help available while the backend returns 403 or 503 and avoids serving protected data to a nonmember.

**Rejected alternative:** serve `/paysupport` through the private DRF endpoint or gate it behind membership. Rejected because the access prompt during denial and timeout must still open payment help without disclosing protected details.

## Fail closed on inconclusive membership checks

**Id:** 0196e173-3b5a-452c-887c-fddb91a0f5bd
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-01 implementation decisions; ticket-02 acceptance criteria; commits 1752fad, 12bad33
**Revisit when:** Telegram adds new chat member statuses or a cached membership signal becomes authoritative

`getChatMember` accepts creator, administrator, member, and restricted participants with `is_member=true`. Confirmed nonmembership (`left`, `kicked`, or restricted with `is_member=false`) returns 403 with a join link and fresh-check action. Any other result, malformed response, or request failure returns 503 with a retry action.

**Reason:** owners, administrators, members, and still-member restricted participants must proceed, while uncertainty must withhold access without misclassifying a member as departed. Separating 403 from 503 lets the prompt tell a confirmed nonmember to join and a member with a failed check to retry.

**Rejected alternative:** allow access when the check is inconclusive, or collapse every nonmember and unknown result into one denial. Fail-open was rejected because it exposes protected views when membership cannot be verified; collapsing was rejected because a transient Telegram or network failure would incorrectly push a member to rejoin.
