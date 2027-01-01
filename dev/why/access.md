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

## Private chat required for Orders and payments, with `/paysupport` still reachable

**Id:** 2404695b-a41c-42d4-b733-9c0470e188db
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-01 implementation decisions; ticket-03 acceptance criteria; commits 2341ab8, e151da9, 3aaf15c
**Revisit when:** Order or payment information must be shown in group chats, or Telegram chat-type handling changes

The private update endpoint rejects non-private chat types with 403 `private_chat_required` and a Persian prompt directing the Customer to private chat, without returning Order or payment details. The aiogram message and callback handlers answer group interactions with the same prompt and do not forward them to the backend. Group payment attempts leave records unchanged and queue no file send or payment, while `/paysupport` remains answered directly in the group. The private-chat check runs before the payment/refund branch, while the channel membership check stays inside the Customer-interaction branch so incoming payment evidence and refunds continue independently.

**Reason:** Orders and payments belong in a one-to-one chat where the sender's identity and ownership are clear. Group displays can reveal protected details to other members, and a group attempt must not mutate Orders or trigger delivery or payment. `/paysupport` reveals no protected details, so keeping it available in groups preserves help access.

**Rejected alternative:** serve Orders and payments in group chats, or reply in the group with an error naming the reference. Rejected because group responses and callbacks can expose Order or payment information and weaken ownership checks. Gating `/paysupport` behind private chat was rejected because payment help must stay reachable from denial and timeout prompts.

## Authorize Order access by owning Customer and hide foreign references behind 404

**Id:** 3a24d674-b2a5-4f4d-8208-cf11b1988e4b
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-01 risks and proof; ticket-03 and ticket-06 acceptance criteria; commits 1769e56, 7dd0169, 2341ab8, 44c3658
**Revisit when:** shared Order access or another Customer role is introduced

Order views and opaque callbacks resolve the reference only against Orders owned by the current sender's Customer. A matching `researcher_name` grants no access. Foreign and unknown references return the same 404 payload (`order_not_found`, `return_to_main_menu`) with no Order details, and denied callbacks leave records unchanged and queue no file send or payment. Order action inputs, including title-edit version and payload, are validated only after ownership resolution, so foreign malformed edit actions return the same 404 rather than a validation error.

**Reason:** a forwarded button or the researcher's name on an Order is not proof of ownership. Indistinguishable 404 responses prevent another Customer from learning whether a reference exists, while authorizing against the resolved Customer blocks forwarded actions before they reach owning modules. Checking ownership before action validation keeps foreign malformed requests from returning input errors that reveal the reference exists.

**Rejected alternative:** distinguish 403 forbidden from 404 not found, grant access by matching the researcher name, or validate action input before ownership. Rejected because distinct responses leak reference existence, a name is not an identity credential, and early validation returns 400 for foreign references.

## File references scoped to the owning Order and Customer

**Id:** a2db4229-1fb7-4391-92eb-07353d06a426
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** ticket-03 acceptance criteria; commit 24a75b8
**Revisit when:** files can belong to multiple Orders or Order ownership can be shared

A file callback must match both the Order reference and the file reference to the current Customer and to the same Order. Swapping file references between two Orders owned by the same Customer fails with the same indistinguishable 404 as an unknown file.

**Reason:** checking only that the Customer owns both Orders would accept a valid file reference attached to the wrong Order. Matching the file to its owning Order keeps opaque callback pairs consistent.

**Rejected alternative:** authorize file callbacks only by the Customer's ownership of all referenced Orders. Rejected because swapped file references between the same Customer's Orders would pass authorization.

## Persian navigation served by the Access backend as structured payloads

**Id:** a4ba9cff-0f09-4ddb-9d76-aafa19b6da78
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** spec-01 implementation decisions; ticket-04 acceptance criteria; commits 52673b5..8262764
**Revisit when:** another chat transport replaces the aiogram bot, or a view must fetch data directly from another owning module in the bot

Commands (`/start`, `/purchase`, `/subscriptions`, `/wallet`, `/price`, `/terms`, `/support`, and `/start <token>`) and `view:*` callbacks are routed in the private update endpoint, which returns structured view payloads (message, buttons, or view-specific fields) for the aiogram adapter to render. Menu labels, button actions, and command destinations are defined by the backend rather than constructed in the bot.

**Reason:** spec-01 establishes the single aiogram long poller and private DRF interface, with only the backend and workers accessing PostgreSQL and private files; ticket-04 requires commands and buttons to pass the same access checks and use owning-module interfaces. Routing every entry point through one authenticated endpoint keeps membership, private-chat, and ownership checks in one place, including on old buttons. Returning one structured payload shape for the adapter is inferred from the ticket-04 implementation rather than stated verbatim in the spec.

**Rejected alternative:** build the menu and view text inside the aiogram handler or add separate public endpoints per view. Rejected because bot-local views would bypass the shared membership gate and duplicate owning-module data, while separate endpoints would spread access checks across routes.

## Terms and `/support` read one Access configuration row while `/paysupport` stays local

**Id:** c9b94782-ea53-432f-92ec-9fbefcfa5c34
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** ticket-04 acceptance criteria and configuration scenario; commits 450747b, 6806035
**Revisit when:** `/support` and `/paysupport` need to share one contact source, or configuration moves to a multi-row settings table

`access.Configuration` is a single row (`pk=1`, seeded by migration) storing terms plus Telegram and email support contacts. `/terms`, `/support`, and their menu views read that row on each request. `/paysupport` continues to answer in the bot from environment contacts.

**Reason:** ticket-04 requires changing configuration to change the displayed terms and contacts; the acceptance scenario updates the database row directly and expects the next request to show the new values. Keeping the row in Access lets the authenticated backend own the displayed values in one place. Keeping `/paysupport` local preserves payment help during membership denial or backend failure, as recorded above; unifying the two contact sources is deferred. The database-row choice over environment variables is inferred from the scenario and implementation.

**Rejected alternative:** keep terms and support contacts in bot environment variables alongside `/paysupport`, or introduce a multi-row key/value settings table. Environment configuration was not chosen because it puts display text in the bot adapter and changes outside the backend; a multi-row table was unnecessary for a single current terms and contact set.

## Structured denial payloads keep join, check and `/paysupport` controls renderable

**Id:** 5ff79c37-959b-4fdb-9cb0-be17e12d85f1
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-01 implementation decisions; ticket-04 acceptance criteria; commits 8210c7f, 7a6f2bc, 8262764
**Revisit when:** denial handling moves to Telegram-native flows or the bot HTTP adapter changes its error contract

The membership-denial payload includes `reason`, `action`, `join_url`, `button`, and `support_command: "/paysupport"`. The bot HTTP adapter parses JSON before raising HTTP errors and returns structured dict payloads even for 4xx and 5xx responses; the aiogram adapter renders the join-link button, fresh-check button, and support command, and sends structured callback replies as a new message rather than an `answerCallbackQuery` toast.

**Reason:** a denied Customer must see the configured join link, a fresh membership check, and reachable payment help without exposing protected information, while access policy stays owned by Access. Raising on HTTP errors before parsing would discard the denial and retry payloads, and Telegram callback answers cannot carry inline keyboards, so structured controls need a message reply.

**Rejected alternative:** let the bot hardcode denial and support text, call `raise_for_status()` before reading the response body, or deliver structured views only through callback-answer text. Rejected because the bot would duplicate Access policy, lose the denial controls on 403/503, or omit the join and fresh-check buttons.

## Legacy Persian menu labels translated at the bot seam

**Id:** 41d444d8-0f73-4f06-83e1-4978eb5017e4
**Type:** workaround
**Status:** active
**Evidence:** inferred
**Source:** ticket-04 and spec-07 ticket-01 acceptance criteria and aiogram scenarios; commits c85896d, 8187160, 8d24ca8
**Revisit when:** old Persian-label menu buttons are no longer retained in Telegram chats

`handle_callback` maps the Persian menu labels (shop, order history, Wallet, prices, invitations, statistics, terms, support) to the same `view:*` actions used by new menu buttons before forwarding to the backend.

**Reason:** inline keyboards already delivered to Telegram chats keep their old callback data; ticket-04 requires old menu buttons to trigger a fresh membership check. Mapping the labels routes old presses through the backend gate instead of letting them fall through as unknown actions. The retention constraint is inferred from Telegram behavior and the ticket-04 scenario.

**Rejected alternative:** accept only `view:*` callback data or rely on updating previously sent messages. Rejected because the bot cannot retroactively rewrite keyboards already stored in Telegram clients.

## Referrals serves ticket-04 views with spec-07 rules deferred

**Id:** 460a1033-bd57-45a5-8534-5e1e0e133442
**Type:** decision
**Type:** constraint
**Status:** superseded
**Evidence:** confirmed
**Source:** ticket-04 acceptance criteria; spec-07 implementation decisions; commits 7d77cc0, 9b758f2, 623a4ad
**Revisit when:** already superseded by the first-eligible-attribution entry below

A minimal `referrals` app provides stable personal invitation links, invited Customer counts, reward totals, and `/start <token>` attribution by creating Referrals records; ticket-04 routes invitations and statistics to its services and records the inviter without changing the sender's Customer identity. Spec-07 rules — first-Deposit cutoff, cycle and late-attribution rejection beyond the basic self-link guard, replacement links, and 100-Star reward granting during Final Payment settlement — were not implemented in ticket-04 and were deferred to later spec-07 tickets.

**Reason:** ticket-04 only needs the navigation entry points and the owning module's interface, while ticket-04 explicitly leaves business rules to the corresponding specs and spec-07 owns invitation eligibility, settlement integration, and race scenarios. Implementing those rules early would mix specs and preempt spec-07's concurrency design.

**Rejected alternative:** place Referrals logic in Access navigation code or implement full spec-07 attribution and reward rules in ticket-04. Rejected because spec-07 assigns those rules to the Referrals module and its settlement integration and race scenarios.

## First eligible invitation attribution rejects cycles under a Customer lock order

**Id:** 0757432b-ef7b-465b-98de-0b659db7385d
**Type:** decision
**Type:** constraint
**Status:** superseded
**Evidence:** confirmed
**Source:** spec-07 ticket-02 acceptance criteria; commits 431adbd, 4e8538b
**Revisit when:** already superseded by the participating-Customer attribution lock entry below

Invitation attribution locked Customer rows in ascending primary-key order inside its transaction before checking the first-Deposit cutoff, resolving the token and checking the invitation graph. Before creating an attribution it walked existing invitation edges from the invited Customer and rejected any link that would make the inviter reachable, covering self-links, reciprocal links and transitive cycles while preserving every accepted invitation. Failed access checks, unknown tokens, invalid links and a settled first-Deposit cutoff left the Customer eligible for a later valid link.

**Reason:** a reciprocal pair entered concurrently could otherwise let two transactions each see an acyclic graph and both create an edge, so locking the participating Customers in deterministic order gives the two requests one shared serialization point and prevents deadlocks between opposite lock orders. Walking the existing edges detects longer cycles without deleting prior valid invitations, and refusing invalid entries without writing keeps eligibility intact.

**Rejected alternative:** guard only against self-links or check cycles without shared Customer locks, or remove earlier accepted invitations to break a cycle. Unlocked cycle checks race in PostgreSQL, and deleting accepted edges would erase valid attribution and change inviter counts.

## Invitation attribution locks only participating Customers

**Id:** bf75ad94-0a11-4a4e-b99f-6c3d117ac8e1
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-07 ticket-03 acceptance criteria; commits 1f594d5, bdd5773; `tests/tdd/spec07-ticket03-test01.test.ts` through `tests/tdd/spec07-ticket03-test05.test.ts`
**Revisit when:** invitation attribution moves off Customer row locks, or another transaction must serialize with attribution without locking a Customer row

Invitation attribution resolves the invitation token first, then locks only the participating inviter and invited Customer rows in ascending primary-key order before checking the first-Deposit cutoff and invitation cycles. First Deposit settlement keeps locking the invited Customer through `close_invitation_eligibility`, so attribution and settlement share that row as their serialization point. The first-Deposit cutoff is stored on the Customer independently of payment or fulfillment state, so a completed refund and a server restart do not reopen attribution.

**Reason:** locking every Customer row serialized unrelated invitation attempts and could stall first Deposit settlement for unrelated Customers, while locking only the participating rows still gives reciprocal links, competing inviters and settlement one shared deterministic lock order with no deadlock between opposite lock orders. Keeping the cutoff on the Customer rather than deriving it from payment state preserves eligibility closure across refunds and restarts.

**Rejected alternative:** continue locking all Customer rows in primary-key order, or lock only the invited Customer without the inviter. The global order was safe but blocked unrelated Customers; locking only the invited row would let concurrent reciprocal requests lock different rows and each see an acyclic graph.

## Order history uses signed owner-bound keyset cursors

**Id:** 2b21aab4-7868-402e-8a12-3c15abe49c40
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** ticket-05 acceptance criteria; commits 39a3648, a6b5b33, 6eb9953
**Revisit when:** Order history needs jump-to-page navigation, Order ordering changes, or history moves beyond the single bot endpoint

Order history pages newest-first by `created_at` then `pk`. The next-page button carries a Django `signing` token containing `customer_id`, `created_at`, and `order_id`; later pages filter strictly after that `(created_at, pk)` pair for the owning Customer, and foreign, tampered, or malformed cursors raise the same safe `order_not_found` 404 used for unknown Order references.

**Reason:** equal timestamps across a page break need a tie-break beyond `created_at` so traversing all pages returns each owned Order exactly once. Binding the cursor to `customer_id` inside the signature and failing closed on decode prevents another Customer from replaying a cursor and prevents malformed input from falling back to an unrestricted query; the ticket criteria confirm the ownership and fail-safe behavior. Reusing the safe 404 keeps cursor and Order existence indistinguishable. The keyset tie-break and signing mechanism are inferred from the implementation rather than stated verbatim in the criteria.

**Rejected alternative:** offset or page-number pagination, or an unsigned cursor. Rejected because offset pages can duplicate or skip Orders when timestamps tie or rows interleave, and an unsigned cursor can be forged or replayed across Customers.

## Order detail projects Orders state and stored deadlines

**Id:** 443db59d-ae3e-49f8-9988-24a680554c17
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** ticket-06 acceptance criteria; system design; commits 4f63899, b14d8a1, 55212b1
**Revisit when:** Payments, Delivery, or Revisions own records that Order detail must read, or installment and deadline facts move out of Orders

`orders.services.order_detail` reads the Customer-owned Order and derives installment status and permitted actions directly from `Order.state`: Deposit is settled outside intake/awaiting_deposit, Final Payment is settled in paid_awaiting_delivery/delivered, Final Payment is offered only in ready_for_final_payment, and title editing was originally offered only in awaiting_review for thesis_proposal; spec-08 ticket-02 later opened it in intake, awaiting_selection, awaiting_deposit and awaiting_review unless the draft was discarded. Delivery and Revision deadlines render only when the stored accepted_at/due_at or revision_confirmed_at/revision_due_at pair is present.

**Reason:** ticket-06 must show current state, installment status, deadlines, and permitted actions while Payments, Delivery, and Revisions have no implemented interfaces yet. Keeping the detail view a read projection of Orders columns leaves settlement, deadline calculation, and file release to those owning modules instead of duplicating their rules during spec-01. Deriving status and action availability from state is inferred from the implementation rather than stated verbatim in the criteria.

**Rejected alternative:** query Payments, Delivery, or Revisions records from the detail view, or calculate deadlines in the view. Rejected because those modules are outside spec-01 and the system design assigns settlement and deadline calculation to them; computing them here would duplicate rules before their interfaces exist.

## Tehran Solar Hijri dates formatted in the backend from stored UTC instants

**Id:** 8367c1dd-9db6-4aaf-82ce-265305640353
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** spec-01 acceptance criteria; system design; ticket-06 acceptance criteria; commits 55212b1, 6fed6d6
**Revisit when:** a shared Persian calendar dependency is adopted, or date formatting moves to the bot adapter

`orders.services.format_tehran_datetime` converts stored UTC instants to `Asia/Tehran`, converts the date with an in-module Solar Hijri algorithm, and renders Persian digits, so `2025-03-20T21:00:00Z` displays as `۱۴۰۴/۰۱/۰۱ ۰۰:۳۰`. The detail service formats the Persian message and the aiogram adapter renders that backend message as-is, without changing the stored instant.

**Reason:** spec-01 and system design require UTC storage with Tehran local Solar Hijri display, and the acceptance case pins both the UTC instant and the date rolling to the next day in Tehran. Formatting in Orders keeps display logic with the owning module and lets the bot remain a renderer; the standard-library conversion avoids a calendar dependency for one format. The backend-side location and conversion method are inferred from the implementation.

**Rejected alternative:** format dates in the aiogram adapter. Rejected because backend view payloads own message content and the bot would duplicate Persian display rules. Whether an external Solar Hijri library was considered is unknown.

## Versioned title edits use row-locked conflicts and require a valid version

**Id:** 35850b1c-ab6d-4b51-8e81-1547f1a811c3
**Type:** decision
**Type:** workaround
**Status:** superseded
**Evidence:** confirmed
**Source:** spec-01 system design; ticket-06 and spec-02 ticket-03 acceptance criteria; commits b14d8a1, 44c3658, e3cc623, 358b9ad, 806aaaa, 5ed2c55, d9575ec
**Revisit when:** already superseded for editable states, versionless prompt callbacks and retry-key handling by the entry below; row locking, version conflicts and versionless title mutation rejection remain active

`edit_title` callbacks embed the Order version in opaque callback data (`edit_title:<reference>:<version>`). The handler locks the owned Order with `select_for_update()` in a transaction, rejects edits outside awaiting_review/thesis_proposal with 409 `title_locked`, rejects a stale version with 409 `order_version_conflict`, and returns the latest authorized Order title and version with the `open_order_detail` action. Current-version edits validate a non-empty title up to 255 characters and increment the version. Any callback carrying a `title` without a valid version (missing separator, non-numeric, or less than 1) returns 400 `invalid_order_version` without writing, while a prompt-only versionless `edit_title:<reference>` callback without a title still returns the generic acknowledgement after ownership is confirmed.

**Reason:** a button replayed after another edit or Manager Acceptance must not overwrite a newer title, and embedding the last-seen version in callback data carries it without server-side conversation state. Locking the row serializes a title edit against concurrent edits and acceptance, including edits submitted under distinct retry keys, while 409 responses carry the latest version so the bot can refresh from detail. A versionless prompt callback is not a mutation, so acknowledging it preserves older keyboards already delivered; accepting a title edit without a version would allow an unversioned mutation to bypass conflict detection.

**Rejected alternative:** let the latest edit win, keep the last-seen version in server-side session state, reject the versionless prompt callback too, or accept versionless edits. Last-write-wins would silently replace a title changed since the button was shown; session state would not travel with forwarded buttons or survive restarts; rejecting prompt-only legacy callbacks would turn older delivered keyboards into validation errors, while accepting title edits without a version leaves edits unprotected against stale views.

## Title edits stay open through review with a stored reply prompt

**Id:** b0f2a629-ac8d-47f7-854b-c84929681586
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-08 implementation decisions; ticket-02 acceptance criteria; commits b80220b, c89cdaf, 1f5161a, a656a11

Thesis proposal titles are editable in `intake`, `awaiting_selection`, `awaiting_deposit` and `awaiting_review` unless the Order has a discarded draft. A title mutation locks the Order, requires ownership, membership and the current version, updates `Order.title`, its version and the linked `IntakeAnswer` together, commits the title notification and stores the result under the retry key. A callback without a title opens a Persian prompt recorded in `TitleEditPrompt` for the Customer with the Order and version; the following plain reply applies the edit and returns either the active intake's current step or Order detail.

**Reason:** the Customer must be able to correct a title during intake, after selecting a Price Offer and through review while keeping prior answers, current step, Quote and funding intact, and both the Customer and Manager must see the same latest title. Updating the intake answer with the Order keeps resumed intake consistent with history and review. Persisting the prompt on the Customer lets a reply after a restart or a retried update target the same Order version while the mutation retry record handles replay and changed input. Locking discarded drafts keeps an abandoned form from mutating a title.

**Rejected alternative:** alternatives unknown — the recorded commits and criteria do not show whether a separate stored prompt row was weighed against conversation state held elsewhere.

## Manager Acceptance locks the reviewed Order version and freezes the Quote duration

**Id:** 54508842-81f1-49e8-b88e-689b8169a838
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-08 implementation decisions; ticket-03 acceptance criteria; commits 6b66fcd, b9cc601, ea16b49

`accept_order` locks the Order row, requires Manager change permission, an `awaiting_review` state, a settled Deposit and the reviewed version. It sets `accepted` and increments `version`, stores `accepted_at` in UTC and `due_at` as the fixed Quote duration in 24-hour days later, clears pending title prompts and writes the redacted `accept_order` Manager audit entry in the same transaction. Stale reviews return the latest version and title for fresh review, identical retries return the original commitment, fresh keys after acceptance are rejected, and an audit failure rolls back the acceptance so the Order remains editable in review.

**Reason:** the Manager must commit only to the version and title actually reviewed, and the selected Quote owns the duration so catalog repricing before or after acceptance cannot change the promised deadline. Writing state, deadline and audit together prevents an untracked acceptance, while binding retries to the correlation key keeps a replayed accept from moving the deadline or creating a second audit entry.

**Rejected alternative:** accept without the reviewed version or recompute the deadline from current catalog rates. Spec-08 identifies accepting an unseen title as a risk, and fixed Quotes exist so later catalog changes cannot alter obligations; whether a separate retry store besides the Manager audit correlation key was considered is unknown.

## Manager Decline locks the reviewed Order version and opens per-source refund work

**Id:** 1eecaf87-616b-42f2-9ede-f8e7e0b11426
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-08 implementation decisions; ticket-04 acceptance criteria; commits bd270b7, 340853e, 1c5759d, 85be653, 7a185b0

`decline_order` locks the Order row, requires an `awaiting_review` state, a settled Deposit obligation and the reviewed version; the admin page enforces Manager change permission. It sets `declined`, increments `version`, deletes pending title-edit prompts, records one pending `RefundPortion` per spent `WalletAllocation` linked to that original allocation and one for the `PaymentReceipt` linked to its original charge ID and amount, commits one `refund` outbox request keyed `refund:<order.reference>:v<version>` and a redacted `decline_order` Manager audit entry in the same transaction. Unique constraints enforce one portion per allocation and per receipt. Stale reviews return the latest state and version, identical retries return the original decision, changed input and fresh keys after decline are rejected, and audit or work failure rolls back the Order change, portions and work so the Order remains editable in review.

**Reason:** a Deposit can be funded by several restricted Wallet grants and an external Telegram charge, and the later refund tickets must restore each original source without repeating completed portions. Linking each portion to its original allocation or receipt preserves source identity and amount for idempotent per-portion refunds, while locking the Order and binding the reviewed version make acceptance and decline mutually exclusive and stop a stale decision from declining a title the Manager did not see. Committing the decision, audit entry, portions and durable work together prevents a declined Order with no refund record or an untracked decision.

**Rejected alternative:** recompute refund amounts from current balances at refund time, or commit decline and refund work separately. Current balances can change after settlement and lose the original funding sources, and separate transactions could leave a declined Order without durable refund work or an audit entry without the decision behind it. Whether a pre-allocated refund ledger was weighed against embedding portion specs in the outbox payload is unknown.

## Error prompts render only known reasons and whitelisted fields

**Id:** a18a6663-6926-48e2-93c6-e6a316941976
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-04 acceptance criteria; commits d665a4d, 507fbf6, 42bc4d7
**Revisit when:** private HTTP error payloads gain another Customer-visible field or a shared message catalogue replaces the bot's prompt table

The aiogram error renderer ignores any backend-supplied `message` text and renders only a fixed Persian message chosen from the response `reason`, with action buttons derived from known `action` values. The stale-edit `order_version_conflict` prompt additionally interpolates only the latest Order title and Persian-digit version from the response and offers an `order:<reference>` review button; `retry_key_conflict` maps its `use_new_retry_key` action to return to the main menu.

**Reason:** backend error payloads can carry exception details if a handler or dependency includes them, so the bot must not treat arbitrary response text as Customer-safe. Whitelisting reasons, actions and the stale-edit Order fields keeps every failure prompt stable and Persian while still giving the Customer the latest title and version to review; `use_new_retry_key` has no direct Customer gesture, so it becomes a main-menu return.

**Rejected alternative:** render the backend `message` field when present, or display raw reason and action strings. Rendering backend text could expose injected tokens, payment secrets, private paths or tracebacks in Telegram; displaying internal codes would not be a safe Persian prompt or an actionable control.

## Versioned Customer profile edits match retries through a redacted audit digest

**Id:** 67df12be-32cf-42af-87dd-8551876b9922
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-11 implementation decisions; ticket-03 acceptance criteria; commits 1da0708, 29e0790, c6e8419, 7fea173
**Revisit when:** profile audit redaction changes, or retry idempotency for Customer edits moves to a dedicated retry record

Customer display-name edits go through a dedicated versioned `edit-profile` action instead of the standard admin form, which stays read-only. The action locks the `Customer` row, requires the last-seen `version`, rejects blank or overlong names, increments the version, and commits a redacted `update_customer_profile` `ManagerAction` in the same transaction. Because audit `before` and `after` display names are redacted, the audit entry stores a SHA-256 digest of the submitted display name so an identical replay (same actor, target, reason, expected version and name) can be recognised and returned without a second change, while changed input under the same correlation key conflicts. Only the profile fields are read from the request, so forged Telegram identity, first-Deposit, Wallet and invitation fields are ignored.

**Reason:** spec-11 excludes names from audit history while ticket-03 requires both a redacted audit entry and replay of a successful request creating no second change. Keeping a digest in the redacted audit record lets retries be verified without retaining the display name or adding another persistence surface, and the version check plus row lock keeps competing edits to one winner whose latest record is shown for reviewed resubmission. Reading only allowlisted form fields keeps the profile action from becoming a back door to immutable evidence or financial and attribution records.

**Rejected alternative:** store the plaintext display name in the audit payload to compare retries, or reject every repeated correlation key as a conflict. Plaintext would violate audit redaction, while rejecting identical retries would break the required idempotent replay; a separate retry table was not present and the audit correlation key already scopes the operation. Whether a dedicated `MutationRetry` record was weighed at implementation time is unknown.

## Shop configuration bumps the Synthetic Data wording version only when wording changes

**Id:** 18296ea2-a602-4514-8e9b-d07bf5faec91
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-11 implementation decisions; ticket-05 acceptance criteria; commits e506693, 5a389c4, 2d0cdfb
**Revisit when:** configuration moves beyond the single row or Synthetic Data consent stops snapshotting wording and version

The single `Configuration` row gains a `version` field, and Managers update terms, support contacts and Synthetic Data terms through `update_configuration`, which normalizes values, locks the row, requires the last-seen version, increments `version` on every accepted edit, increments `synthetic_data_terms_version` only when the wording changes, and writes a redacted `update_configuration` `ManagerAction` in the same transaction. Stale versions return 409 with the latest version, invalid values return 400, and a failed audit write rolls back and returns 503. Identical retries under one correlation key return the committed row when actor, target, reason, expected version and redacted state match, while changed input conflicts.

**Reason:** Synthetic Data consent snapshots the wording and version shown at acceptance, so editing other shop terms or contacts must not relabel prior consent, while changing the wording must issue a new version for future consent. Committing the version, wording version and redacted audit entry together makes the configuration change atomic and idempotent through the existing correlation key instead of adding another retry store.

**Rejected alternative:** increment `synthetic_data_terms_version` on every configuration edit, or store configuration retries in `MutationRetry`. Incrementing on unrelated edits would make unchanged consent wording appear revised, and `MutationRetry` is scoped to Customer mutations while Manager audit entries already carry the correlation key.
