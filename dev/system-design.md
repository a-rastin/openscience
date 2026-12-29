# System Design

## 1. Purpose and vocabulary

Open Science (اوپن ساینس) sells research writing and editing through a Persian Telegram bot. The design keeps each Order’s instructions, financial commitments, files and deadlines traceable from intake through Revision. The [agreed intent](intent.md) defines launch scope. The [bilingual glossary](glossary.md) governs names in code, tests and Persian messages.

The Customer controls the Order even when it names a different researcher. A Manager reviews the work, makes commitments and supplies finished documents. A Price Offer can change. A Quote fixes the selected terms before any money moves.

## 2. System scope and governing decisions

The private backend owns business decisions. Telegram supplies identity, public channel membership, Stars payments and message delivery. The private channel holds document copies. Telegram support and email connect Customers to human help. Neither support route grants access to an Order.

The Manager prepares and labels documents, including any use of Synthetic Data. The bot preserves the supplied files. No automated writing, research generation or MCP integration is required by the launch workflows.

## 3. Subsystem decomposition

```text
Customer ↔ Telegram ↔ aiogram 3 (one long poller) ↔ private DRF interface ┐
Manager  ↔ Caddy    ↔ Django Unfold dashboard ───────────────────────────┤
                                                                      ↓
                                                          Django business modules
                                                            ↕              ↕
                                                       PostgreSQL     private files
                                                            ↕
                                                     background work → Telegram
```

The bot handles Persian conversation and Telegram updates. Both entry points call the same Django modules. Only the backend and its workers access business records and private files. A private HTTP hop isolates database credentials but makes timeouts and replay part of the bot interface. Long polling avoids public bot ingress and requires one active receiver.

## 4. Subsystems and modules

| Module | Interface used by callers and tests | Implementation kept inside |
| --- | --- | --- |
| Access | Identify Customer, authorize action, show support and terms | Telegram identity, membership and ownership checks, configured contacts |
| Catalog | List offerings, read or change terms | Degree-specific rows, standard and Rush settings, change history |
| Orders | Resume intake, submit answers, edit title, accept or decline | Form branches, consent evidence, document references, deadline calculation |
| Quotes | Present both options, select one | Consistent catalog read, stale selection detection, fixed installment split |
| Payments | Start checkout, validate pre-checkout, settle or reverse | Invoice correlation, source allocation, receipt deduplication and refund tracking |
| Wallet | Redeem Discount Code, apply or restore credit, show balance | Global redemption uniqueness, credit restrictions and ledger entries |
| Referrals | Issue link, attribute invitation, reward Final Payment | Attribution rules, self-invitation rejection, once-per-Order reward |
| Delivery | Register files, mark ready, release or redeliver | Archive checks, storage references, release checks and delivery evidence |
| Revisions | Submit, amend, confirm and complete | Free entitlement, fee, request versions and deadline |
| Notifications | Configure and schedule messages | Persian templates, recipients, retry state and duplicate suppression |
| Audit and Reports | Trace actions, list commitments, summarize receipts | Historical changes and read-only projections over authoritative records |

Orders coordinates review and Payments coordinates settlement. A caller requests a business action once. It never sequences ledger writes, rewards and status changes itself. Return the committed result and pending work identifiers. Accept clocks, Telegram and file storage at the seams where production and test adapters differ.

## 5. Information ownership

PostgreSQL is authoritative for Orders, money and permissions. Catalog owns current terms. Quotes owns the selected snapshot. Orders owns intake and acceptance. Payments owns obligations, attempts and external receipts. Wallet owns credit provenance and redemption. Referrals owns attribution and reward links. Delivery owns file versions and successful sends. Revisions owns request history and eligibility. Notifications owns message attempts. Audit owns the Manager action history.

A module changes its own records. Related changes share one database transaction. Reports read those records without maintaining a second editable balance or Order status. Private storage owns document bytes. A Telegram message reference identifies a copy. A lost Valkey entry must never change a commitment.

## 6. End-to-end behavior

### Intake and selection

The Persian bot offers the shop, Order history, Wallet, invitation link and statistics, prices, terms and Telegram/email support. Use the [original intake descriptions](../idea.md) for field labels, study types and Degree choices, subject to the agreed intent. Accept free-text Major at every listed Degree.

| Order | Inputs | Initial Base Price in Stars | Rush extra | Standard / Rush days |
| --- | --- | ---: | ---: | ---: |
| Thesis proposal writing | University, Degree, Major, editable title, study type, student, supervisors, optional advisors | By Degree below | 150 | 7 / 3 |
| Research project proposal writing | University, title, study type, main researcher, optional other researchers | 800 | 150 | 7 / 3 |
| Proposal editing | Existing proposal and comments as text, file or both | 800 | 150 | 7 / 3 |
| Thesis writing | University, Degree, Major, proposal and findings/data branch | By Degree below | 800 | 21 / 7 |
| Thesis editing | Existing thesis and comments as text, file or both | 800 | 150 | 7 / 3 |
| Paper writing | Thesis or research project source file | 800 | 150 | 7 / 3 |

| Degree | Thesis proposal | Thesis |
| --- | ---: | ---: |
| دکتری فوق تخصصی بالینی | 1,000 | 3,250 |
| دکتری تخصصی بالینی | 900 | 3,000 |
| دکتری حرفه‌ای | 800 | 2,800 |
| PhD | 800 | 2,800 |
| کارشناسی ارشد | 700 | 2,500 |

Where offered, extra instructions accept up to 500 words of text. Optional Discount Code entry uses the same redemption action as the Wallet. For thesis writing, request findings first, then data if findings are absent. Require the indicated file when available. If neither exists, show the Synthetic Data terms and record an explicit affirmative response with Customer, Order, wording version and time. Without consent, stop before pricing.

Keep one resumable intake draft per Customer in PostgreSQL, including the current step and accepted answers. Resume it after a restart or lost Valkey state. Require completion or explicit discard before switching forms. Selection converts the draft into a quoted Order. Discard cannot cancel a quoted Order.

Present both totals and durations. At selection, compare all four values against current terms under the same transaction that fixes the Quote. If any differ, return both fresh options and require a new selection. Otherwise create one Quote and its two obligations. Later catalog edits cannot rewrite them.

### Fulfillment

Settle the Deposit before review. Allow thesis proposal title changes through review. Manager Acceptance checks the reviewed version and fixes the deadline. Decline instead initiates a full source-matched refund. The Manager manually labels Synthetic Data before supplying finished files.

Once the required archive is ready, notify the Customer and offer Final Payment. Settlement records any Referral Reward and schedules release. Check membership again immediately before releasing to the owning Customer. If absent, retain the paid Order for access after rejoining. A readiness notice, payment or private channel copy cannot start the free Revision month.

### File handling

Use Telegram’s hosted interface. Limit Customer uploads to the [20 MB download limit](https://core.telegram.org/bots/api#getfile) and outgoing ZIPs to the [50 MB document limit](https://core.telegram.org/bots/api#senddocument). Explain size errors before advancing intake or marking work ready. Ask for a smaller file. Validate actual bytes and file types, quarantine unsafe uploads, and never execute uploaded content.

The Manager uploads one complete ZIP per delivery version. Inspect it with bounded expansion and reject paths outside the archive root, links, duplicate names, unreadable files or missing required formats. Require the main PDF and editable DOCX for every offering, plus PDF and HTML slides for proposals and theses, including editing. Preserve the original ZIP bytes and verify the checksum before release.

Persist uploads privately before marking them available. Mirror each document asynchronously to the separate private channel and record its message reference. A failed mirror remains visible for retry without blocking delivery. Keep delivered Orders available until authorized deletion. Periodically review retained documents. On deletion, block access, cancel queued copies, remove private bytes and request removal of channel copies. Track any removal that cannot be verified. Reapply deletion records after a restore. Copies already downloaded by recipients are outside backend control.

## 7. System-wide constraints

Store instants in UTC. Display dates in Tehran local time using the Solar Hijri calendar. Keep Persian text right-to-left, label actions in words and show total, duration, applied credit and amount due before payment. Preserve the original wording of consent and the version the Customer accepted.

Serialize competing actions on the affected records. Reject stale edits with the latest version. Bind every retry key to the actor, action and input. Return the prior result for an identical retry and reject a changed payload. Use independent uniqueness constraints for financial effects even when a caller supplies a new key.

Check membership for every Customer interaction. Fail closed on an inconclusive check and offer retry. Independently record incoming payment evidence and finish refunds even if access has lapsed. Membership controls the next Customer action and file release. It cannot erase a settled charge.

## 8. Requirements responsibility map

| Requirement from the intent | Responsible modules | Observable check |
| --- | --- | --- |
| Persian shop, history, prices, terms, support and invitations | Access, Catalog, Orders, Referrals | A returning member sees only their own history and invitation link. |
| All six offerings and all Majors | Orders, Catalog | Two Degrees with equal initial prices can be updated independently. |
| Synthetic Data consent | Orders, Delivery | Missing findings and data block progress until affirmative consent. The Manager sees the consent when preparing files. |
| Current Price Offer and fixed Quote | Catalog, Quotes | Changing either total invalidates both buttons. Repricing after selection leaves both installments intact. |
| Stars, Wallet, promotions and review | Payments, Wallet, Orders | A declined mixed Deposit returns each portion to its source with its original restrictions. |
| Repeat Referral Rewards | Referrals, Wallet | Two fully paid Orders earn 200 credits. Replaying either receipt adds zero. |
| Deadlines and release | Orders, Delivery, Notifications | A paid Customer who left the channel receives no ZIP until rejoining. |
| Free and paid Revisions | Revisions, Payments, Delivery | A timely request confirmed after the cutoff stays free. Confirmation starts four days. |
| Dashboard management and reporting | Owning modules, Audit, Reports | A Manager can trace an outstanding amount, overdue delivery or price change to its Order or catalog entry. |

## 9. Technical structure

Use the [proposed stack](../idea.md) in one Django project. Django REST Framework (DRF) exposes the private bot interface. Unfold dashboard actions invoke the same module interfaces and show conflicts instead of permitting unrestricted row edits. The aiogram 3 process has no database credentials. PostgreSQL enforces durable invariants. Valkey brokers Celery jobs and caches transient conversation state. Celery runs background work. Caddy terminates HTTPS. Docker Compose runs the deployment on the private server.

Use Vitest for black-box scenarios through the private HTTP interface against an isolated deployment. Supplement with Python tests at Django and aiogram seams. Exercise races against PostgreSQL, including simultaneous code redemption, title edit versus acceptance, and replay of a paid invoice. Replace external Telegram, time and storage adapters where deterministic failures are needed.

## 10. Identity, privacy, and access

Use the Telegram sender’s numeric ID as the Customer identity. Accept Order and payment interactions in private chat only. Check [getChatMember](https://core.telegram.org/bots/api#getchatmember) against the configured public channel on each action and before each file send. Give the bot the required administrator access there. Accept an owner, administrator, member or restricted participant who is still a member. Otherwise offer a join link and a fresh check. Provide payment help via [/paysupport](https://core.telegram.org/bots/payments-stars) even in the access prompt without disclosing protected details.

Bind each file and action to its Customer and Order. Use opaque invitation tokens and callbacks. Keep names, research content, email addresses, tokens and payment payloads out of logs and channel captions. Restrict the separate private document channel to the bot and authorized staff. A Customer never needs access to that channel.

## 11. Lifecycles

| Record | Permitted progression and guards |
| --- | --- |
| Order | Intake → Price Offer → awaiting Deposit → awaiting review → accepted → ready for Final Payment → paid awaiting delivery → delivered. A stale offer returns to selection. Decline from review ends fulfillment and opens a refund. |
| Payment attempt | Started → awaiting checkout → approved → settled. Before approval, cancellation or expiry invalidates the invoice. An uncertain approved charge stays pending for reconciliation. |
| Refund | Pending → original sources restored → complete. Show unresolved portions separately. Never retry a completed portion. |
| Revision | Submitted → awaiting fee if paid → awaiting confirmation → confirmed → revised files ready → delivered. Amend text or Word file until confirmation, preserving submission time and fee. |

**Checkout.** Serialize all payment starts for a Customer, including top-ups and Revision fees. Resume the active attempt or report it as blocking another payment. For installments, automatically allocate eligible credit in ascending order of the number of permitted offerings, treating unrestricted credit as shop-wide. Break ties by oldest grant then stable grant ID. Freeze the credit allocation and Stars remainder. Prevent other debits from consuming allocated credit. Cancel or expire only before checkout approval. Approve only a matching, active invoice for the correct Customer, currency and amount. Approval alone moves no money. On verified success, post the credit spend, receipt, obligation and resulting Order changes atomically. A fully covered installment settles directly. A top-up credits the Wallet once against its Stars receipt.

**Decline.** Restore each Wallet allocation with its original scope. Refund the external portion against the original Telegram charge. Preserve pending status if Telegram is unavailable. A timeout requires checking the outcome before repeating the refund.

**Invitations.** Accept the first valid personal link before the Customer’s first settled Deposit. Reject self-links, unknown links, subsequent changes and cycles. Serialize competing graph changes and the first Deposit against attribution. A later refund does not reopen attribution. Reward once per successful Final Payment even if Wallet credit covers it entirely.

**Deadlines.** Add the selected duration in elapsed 24-hour days to Manager Acceptance. Add 96 hours to Revision confirmation. Allow only one active Revision per Order, including while awaiting payment. Amend the open request before confirmation or wait for its delivery.

**Delivery and Revision.** Record the first successful Telegram send of the original ZIP to the Customer with message ID and Telegram timestamp. Telegram confirms sending without establishing whether the Customer opened the file. Redelivery and revised files never move the start. Add one Solar Hijri month at the same Tehran wall time, clamping to the target month’s last day. For example, 31 Shahrivar at noon becomes 30 Mehr at noon. A valid submission at that instant qualifies. Atomically claim the single free entitlement on submission. Charge later or additional requests in Stars before confirmation. Confirmation locks the latest request and starts the four-day deadline. Deliver revised files under the original Order without another Final Payment or Referral Reward.

## 12. Persistent data model

| Records | Durable facts and constraints |
| --- | --- |
| Customer, Manager | Unique Telegram numeric identity per Customer, unique personal link token, separate named Manager identity and permissions |
| Offering, Degree, rate | One current rate per applicable offering and Degree combination, one per offering without Degree. Store whole-Star amounts, positive durations and version. |
| Order, answers, consent | Customer, offering, optional Degree, Major, validated answers, file references, consent evidence, version, state, acceptance time and due instant |
| Price Offer, Quote | Both presented options and Order reference. At most one immutable Quote per Order with selected duration, total and option. |
| Obligation, attempt, receipt | Unique Deposit and Final Payment per Quote. Separate Revision fee or top-up purpose. At most one active attempt per Customer. Unique invoice payload and Telegram charge ID. |
| Discount Code, redemption | Amount, optional deadline and eligible offerings. Unique redemption per code across all Customers. |
| Credit grant, ledger entry, allocation | Owner, source, signed whole Stars, scope snapshot, original grant and attempt references. Reverse with compensating entries. Enforce nonnegative available credit under lock. |
| Invitation, reward | Unique invited Customer, inviter, attribution time and unique rewarded Order linked to its Final Payment and grant |
| Refund portion | Unique original allocation or external receipt, amount, state and evidence. Sum of completed portions equals Deposit before marking refunded. |
| File, archive, send | Order, optional Revision, version, purpose, private key, checksum, size, channel reference, intended recipient, attempts and successful message evidence |
| Revision, amendment | Order, first submission, entitlement claim, fee, versioned content, confirmation and due instant. At most one free claim and one open request per Order. |
| Update inbox, transactional outbox | Unique inbound update ID, processing result, unique outbound effect key, target version, attempt count, retry time, lease and completion time. |
| Manager action, notification | Actor, target, operation, timestamp, correlation key and redacted change details. Track notification policy and send outcome separately. |

Index Customer history by Customer and time, work lists by state and deadline, and pending retries by next attempt. Keep file bytes outside the database. Preserve historical references when catalog settings change.

## 13. Calculations

Use whole Stars throughout. For Base Price B and Rush surcharge R, the Price Offer shows B and B + R with their respective durations. For selected total T, Deposit = ⌈T / 2⌉ and Final Payment = T − Deposit. For an installment I and applied eligible credit C, 0 ≤ C ≤ I and the external amount is I − C. Skip the invoice when that amount is zero.

| Case | Expected result |
| --- | --- |
| Master’s thesis proposal, Rush | 700 + 150 = 850 Stars. Two payments of 425. Three days from Manager Acceptance. |
| Odd total of 801 | Deposit 401, Final Payment 400. |
| Deposit 425 with 100 eligible credits applied | Collect 325 Stars. On decline restore 100 credits and refund 325 Stars. |
| Only thesis credit available for a proposal | Apply zero. The full installment remains payable. |

A Discount Code adds credit once globally. Its redemption deadline governs redemption. Offering restrictions follow the credit through spending and reversal. Each invited Customer’s successful Final Payment earns the inviter 100 credits, including repeat Orders. Top-ups, Deposits and paid Revisions earn zero.

The first eligible Revision costs zero. Additional or late requests cost 100 Stars for either kind of proposal, including editing, and 350 for theses, including editing, and papers.

## 14. MCP, queues, failures and capacity

No MCP client or server participates in a launch workflow. Keep [pre-checkout](https://core.telegram.org/bots/api#answerprecheckoutquery) synchronous and separate from file transfers. Telegram must receive the answer within ten seconds. Reject safely when validation cannot finish in time. Use XTR and match the successful payment against the stored attempt. Quarantine unmatched or conflicting receipts for review. Never treat checkout approval or an invoice message as settlement.

Persist incoming update IDs and processing results before advancing the poll offset. Advance only through durably handled updates. Preserve per-Customer ordering. Keep slow work out of the polling loop. On restart, replay unfinished work using the same identifiers.

Write outbox rows in the transaction that creates each obligation to notify, mirror, release or refund. A dispatcher leases due rows and submits their IDs to Celery through Valkey. Workers recheck current state and prior completion before acting. Mark completion only after recording the outcome. Resubmit expired leases after queue loss or worker failure. Keep uncertain financial outcomes out of automatic replay until reconciled. Track retries by effect key, independently of the Celery job ID.

Bound concurrent file transfers by available memory, temporary disk and Telegram limits. Stream files and check free space before accepting more. Honor Telegram retry delays, back off transient failures and surface exhausted attempts to Managers. A failed send leaves release pending. If the send outcome is unknown, record uncertainty and allow a controlled resend. Only a confirmed send starts the clock. A duplicate physical message is possible.

Measure peak update rate, checkout latency, oldest pending job, queued bytes, daily storage growth and failed sends. Load-test concurrent uploads and payments before launch. Add worker capacity when queues grow while preserving checkout responsiveness. Keep one poller. No traffic forecast is assumed.

## 15. Application interface contracts

The private DRF interface accepts authenticated bot requests. Derive the Customer from the verified Telegram sender, never a form field. Identify the target by an opaque reference and check ownership. Mutations include a retry key and the last seen version for editable records. Dashboard actions derive the Manager from the session.

| Action group | Required input beyond identity | Result or recoverable conflict |
| --- | --- | --- |
| Browse and resume | Requested view, optional history cursor or invitation token | Persian view data, next form step or join prompt |
| Submit intake or edit title | Offering, answers or file references, current step | Next question, validation error or locked title |
| Present and select | Order, then Price Offer reference and standard/Rush choice | Both options, replacement offer or fixed Quote with installments |
| Redeem and pay | Code, obligation reference or top-up amount | Updated credit, active attempt, Stars invoice or settled balance |
| Validate and settle | Telegram query or charge identifier, payload, payer, currency and amount | Approve/reject checkout, recorded receipt or reconciliation case |
| Review and fulfill | Reviewed Order version, decision or file version | Deadline, refund progress, missing files or readiness |
| Request and confirm Revision | Delivered Order, text or Word reference, request version | Eligibility, fee, amendment result or deadline |
| Retrieve files | Order and delivery version | Pending payment, membership required, queued send or prior result |
| Manage shop | Permission, target, expected version and proposed change | Committed change and audit reference, validation error or conflict |

Use HTTP 400 for invalid input, 401 for missing authentication, 403 for denied actions, 404 for inaccessible object references, 409 for competing state and 503 for temporary dependency failures. Return a stable reason and permitted next action. Retry uncertain writes with the same key. Never expose raw exceptions, payment secrets or private paths.

## 16. Security, audit, reports and recovery

Expose only the dashboard through public HTTPS with named accounts, MFA, throttling, secure session cookies and CSRF checks. Disable direct editing of financial history and lifecycle flags. Restrict bot credentials to Telegram adapters and authenticate private HTTP calls with a separate credential. Keep secrets outside source control. Store documents outside the web root and authorize each download.

All named Managers have full dashboard access, including Customer records, documents, Wallet credit and configuration. This simplifies administration and makes every account sensitive. Require a reason for credit adjustments, record them as ledger entries and preserve existing allocations. Managers can review Customer history and referral links, configure promotions and notification schedules, and retry failed messages. Keep required readiness notices enabled.

Record Manager sign-ins, document access, Customer changes, pricing, promotions, notification changes, review decisions, adjustments and recovery actions. Include actor, time, affected record, reason where relevant and redacted before/after values. Commit the audit entry alongside each change. Block dashboard edits to the audit trail.

**Reports.** For a selected Tehran date range, show external Stars receipts including top-ups less completed external refunds. Separately show settled Order installments and Revision fees by purpose and funding source, with reversals shown against their original purpose. Report outstanding Wallet credit as of period end, including allocated but unspent credit. Never add top-ups to Order value. For example, a 100-Star top-up spent alongside 325 external Stars settles a 425-Star Deposit. Net external receipts are 425, settled Order value is 425 and the remaining credit from that grant is zero. Link totals to entries and list pending refunds, unfulfilled Orders and overdue Revisions separately.

**Recovery targets.** Aim for at most 24 hours of lost data and restoration within one day. Take coordinated encrypted off-host backups of PostgreSQL, private documents and deployment configuration at least daily. Keep keys separately. Alert before the newest usable recovery point exceeds the target. A private channel mirror alone cannot recover the business records.

Restore into isolation with polling, outbound jobs and writes disabled. Verify file checksums, deletion records, Quote splits and ledger totals. Compare Telegram [Stars transactions](https://core.telegram.org/bots/api#getstartransactions) with receipts and refunds since the recovery point. Reconcile missing or ambiguous charges before resuming affected payments. Recover missing files from verified copies where possible and flag gaps for Manager review. Rebuild pending work without repeating financial effects. Resume one poller and monitor retries. Run timed restore drills and record actual data loss and recovery duration.

## 17. Deployment and operations

Run Caddy, Django, one aiogram poller, an outbox dispatcher, Celery workers, PostgreSQL and Valkey under Compose on the private VPS. Persist the database and private documents outside disposable containers. Keep DRF, PostgreSQL and Valkey off public ports. Separate production and test tokens, channels, data and storage.

Before first launch, configure both channel IDs, bot credentials, support contacts, terms and Manager access. Seed the catalog once. Verify bot permissions, membership loss and rejoining, a mixed refund, a paid delivery and a Revision against isolated test data. Re-running deployment must preserve Manager price edits.

For upgrades, verify a restorable backup, apply compatible migrations, roll workers and web processes, then replace the single poller without overlap. Check database reachability, polling progress, worker health and storage capacity. Roll back to the previous image only with a compatible schema. Otherwise pause writes and follow the recovery procedure in section 16.
