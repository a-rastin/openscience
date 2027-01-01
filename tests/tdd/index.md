# TDD Tests

| Test | Title |
| --- | --- |
| `spec01-ticket01-test01` | Authenticated private update resolves a Customer and returns a Persian acknowledgement |
| `spec01-ticket01-test02` | Sender identity from message and callback returns a Persian acknowledgement |
| `spec01-ticket01-test03` | Missing, incorrect and Telegram-only bot credentials return 401 before Customer creation |
| `spec01-ticket01-test04` | Customer resolution is concurrency-safe and ignores form identity claims |
| `spec01-ticket01-test05` | Malformed requests and unexpected failures return stable sanitized errors |
| `spec01-ticket02-test01` | Public channel membership gates Customer interactions by getChatMember status |
| `spec01-ticket02-test02` | Temporary membership uncertainty returns 503 with retry and confirmed denial returns 403 |
| `spec01-ticket02-test03` | `/paysupport` from denial and timeout access prompts returns configured contacts without Order or payment details |
| `spec01-ticket02-test04` | Departed Customer cannot reopen an old protected button, rejoining restores access, and payment evidence continues |
| `spec01-ticket02-test05` | Membership denial and timeout still route incoming payment evidence and pending refund requests |
| `spec01-ticket03-test01` | Member accesses own Order in private chat while group request returns 403 without details |
| `spec01-ticket03-test02` | Second Customer named as researcher cannot read Order and foreign and unknown references give indistinguishable 404 |
| `spec01-ticket03-test03` | Forwarded opaque Order action button cannot authorize an action for another Customer |
| `spec01-ticket03-test04` | Group payment attempt returns 403 without changing Order records |
| `spec01-ticket03-test05` | Swapping file references between Orders of the same Customer returns indistinguishable 404 without changing records |
| `spec01-ticket03-test06` | Group callback directs to private chat without forwarding or exposing callback data |
| `spec01-ticket03-test07` | Group payment attempt fails without queueing send or payment while `/paysupport` remains available |
| `spec01-ticket04-test01` | Persian menu labels route shop, Order history, Wallet and prices to distinct destinations |
| `spec01-ticket04-test02` | Configured terms and support contacts update Persian views and start menu |
| `spec01-ticket04-test03` | Personal invitations and statistics route to Referrals while /start token keeps sender identity |
| `spec01-ticket04-test04` | Old menu button triggers a fresh membership check and denial offers `/paysupport` without protected details |
| `spec01-ticket04-test05` | Menu buttons route to same destinations as commands while plain string replies still render |
| `spec01-ticket04-test06` | Denied access renders safe membership controls and menus avoid support chat or private channel links |
| `spec01-ticket05-test05` | Leaving the channel between pages blocks next page and rejoining restores browsing |
| `spec01-ticket05-test01` | Customer with no Orders sees a Persian empty state without pagination controls even when another Customer has Orders |
| `spec01-ticket05-test02` | Interleaved Orders with equal timestamps paginate owner-scoped history until a last page without next |
| `spec01-ticket05-test03` | Replaying another Customer's history cursor returns 404 and malformed cursors fail safely |
| `spec01-ticket05-test04` | Order history lists opaque Order controls and a forwarded Order reference reveals nothing to another Customer |
| `spec01-ticket06-test01` | Awaiting review Order shows settled Deposit and outstanding Final Payment without a delivery deadline, then shows the agreed deadline after Manager Acceptance |
| `spec01-ticket06-test02` | Editable thesis proposal title action disappears after Manager Acceptance while stale edits return 409 with the latest version |
| `spec01-ticket06-test03` | Ready for Final Payment Order offers payment, paid awaiting delivery hides payment and does not claim delivery, and confirmed Revision shows its own deadline |
| `spec01-ticket06-test04` | Order detail renders Tehran Solar Hijri datetime while the stored UTC instant remains unchanged |
| `spec01-ticket06-test05` | Reopening Order detail and invoking actions recheck membership and ownership, denying departed members and hiding foreign references behind 404 |
| `spec01-bug01-test01` | Telegram successful payment message forwards complete payment evidence explicitly |
| `spec01-bug01-test02` | Incoming payment evidence and refund requests are durably recorded independently of membership |
| `spec01-bug02-test01` | Order history returns the shared button contract with an owner-scoped button for every displayed Order |
| `spec01-bug03-test01` | Every generated Order history callback fits within Telegram's 64-byte limit |
| `spec01-bug04-test01` | Backend error responses render safe Persian messages and recovery controls without crashing the bot handler |
| `spec01-bug05-test01` | Personal invitation links use the configured bot username |
| `spec01-bug05-test02` | Configured bot username is validated |
| `spec02-ticket01-test01` | Redelivering an update after a lost response returns the recorded title edit result without applying it twice |
| `spec02-ticket01-test02` | A failed transaction leaves the durable update pending and redelivery commits the title edit once |
| `spec02-ticket01-test03` | After a restart an interrupted update finishes before a later same-Customer update while another Customer can finish first |
| `spec02-ticket01-test04` | Poller keeps offset before an unfinished update and resumes after durable results while forwarding update IDs and senders |
| `spec02-ticket01-test05` | Stalled file transfer does not block new updates or synchronous pre-checkout |
| `spec02-ticket01-test06` | Pre-checkout is routed synchronously while an earlier update for the same Customer is stalled |
| `spec02-ticket02-test01` | A title edit mutation without a retry key returns 400 and leaves the Order unchanged |
| `spec02-ticket02-test02` | Retrying a committed title edit after a dropped response returns the version 5 result with the same pending work identifiers |
| `spec02-ticket02-test03` | Two simultaneous identical title edit requests commit one change and return the same result |
| `spec02-ticket02-test04` | Rolling back a failed title edit leaves no successful retry result and permits a retry |
| `spec02-ticket02-test05` | Changing the title, target or submitted version under the same key returns 409 without a write |
| `spec02-ticket02-test06` | Another actor or action cannot replay the original retry result |
| `spec02-ticket02-test07` | A Customer who loses access cannot retrieve an earlier Order response by replaying its retry key |
| `spec02-ticket02-test08` | Bot retains the same retry key and input across retries of one action |
| `spec02-ticket02-test09` | Django transaction rolls back title edit and retry record together before allowing retry |
| `spec02-ticket02-test10` | Simultaneous changed-input requests under one retry key return one success and one 409 without a second write |
| `spec02-ticket03-test01` | An attempted title change without a valid last seen version returns 400 and leaves the Order untouched while opening the edit prompt still works |
| `spec02-ticket03-test02` | Concurrent title edits for version 4 with distinct keys let one succeed and return 409 with the latest authorized version 5 |
| `spec02-ticket03-test03` | A locked Order refuses an edit with the current version and a foreign reference reveals no title or version |
| `spec02-ticket03-test04` | Concurrent and repeated successful payment evidence with one Telegram charge ID leaves one accepted record and ignores conflicting evidence |
| `spec02-ticket03-test05` | Distinct valid Telegram charge IDs remain independently recordable and events without a charge ID do not collapse |
| `spec02-ticket03-test06` | Payment event Telegram charge IDs are unique per kind while empty identifiers do not collapse |
| `spec02-ticket04-test01` | Private HTTP failures return stable reasons and allowed next actions for each error class |
| `spec02-ticket04-test02` | Unknown and foreign Order references are indistinguishable while a stale edit offers the latest version without overwriting |
| `spec02-ticket04-test03` | Stale edit prompt offers the latest version and the next request reviews it |
| `spec02-ticket04-test04` | Timeout after commit and temporary failure before commit retry with the original key and input and change the Order once |
| `spec02-ticket04-test05` | Bot retries timeout after commit and pre-commit failure with the original key and input |
| `spec02-ticket04-test06` | An injected exception never exposes its token, payment secret, private path or traceback over private HTTP |
| `spec02-ticket04-test07` | Each private HTTP failure renders its stable safe Persian prompt |
| `spec02-ticket04-test08` | Injected exception secrets never appear in the Persian prompt |
| `spec02-ticket05-test01` | Each work type commits one durable obligation and rollback leaves neither change nor work |
| `spec02-ticket05-test02` | A title edit commits a notification obligation and retry returns the same pending work ID |
| `spec02-ticket05-test03` | Committed work survives a Valkey outage and dispatches after recovery without repeating the request |
| `spec02-ticket05-test04` | Two dispatchers lease one due row while future, completed and leased rows stay out and only the row ID is queued |
| `spec02-ticket05-test05` | A worker loads the committed notification and sends it through Telegram while the caller returns without waiting |
| `spec02-ticket06-test01` | A lost Valkey job waits for lease expiry then a new job resumes the same file release without a new business request |
| `spec02-ticket06-test02` | A stopped worker recovers after lease expiry while competing deliveries cannot both claim the same due ID |
| `spec02-ticket06-test03` | An expired worker cannot overwrite a newer completed outcome |
| `spec02-ticket06-test04` | The worker skips obsolete versions, revoked release eligibility and completed effects without sending a file |
| `spec02-ticket06-test05` | Recovery after a recorded outcome finishes without another external call |
| `spec02-ticket06-test06` | An ambiguous Telegram outcome records uncertainty leaving release pending without a Revision period and refund out of automatic replay |
| `spec02-ticket06-test07` | Completion requires a durable outcome and stale claims cannot overwrite a newer outcome during Django recovery |
| `spec02-ticket07-test01` | Telegram retry delay holds dispatch at 29 seconds and makes the effect eligible at 30 seconds |
| `spec02-ticket07-test02` | Successive temporary failures increase retry delay across restarts and a later success stops retries |
| `spec02-ticket07-test03` | Attempt-limit exhaustion stops automatic dispatch and shows the safe failure in Unfold |
| `spec02-ticket07-test04` | A refund timeout leaves its unresolved portion for reconciliation and lease expiry or restart cannot refund twice |
| `spec02-ticket07-test05` | Refund evidence closes completed portions without another call and only confirmed failure reopens an unresolved portion |
| `spec02-bug01-test01` | Refund portion is durably in flight before the Telegram refund call |
| `spec02-bug01-test02` | An expired claim with an in-flight refund enters reconciliation without another Telegram call |
| `spec02-bug02-test01` | Same-customer updates submit in order while another customer is not blocked |
| `spec02-bug03-test01` | Conflicting update receipt replays return 409 and preserve the original receipt |
| `spec02-bug04-test01` | Delayed Celery messages cannot claim or execute work before its persisted retry deadline |
| `spec02-bug05-test01` | Permanent Telegram delivery errors complete the update and record a review log |
| `spec02-bug05-test02` | Transient delivery failure retries only the response without repeating business handling |
| `spec02-bug05-test03` | Transient update failures back off exponentially up to a cap |
| `spec02-bug05-test04` | Polling transport failure keeps the poller alive and recovers |
| `spec02-bug06-test01` | File release binds recipient and document to the Order and skips mismatches |
| `spec02-bug07-test01` | Completed poller update states are pruned below the acknowledged offset while unfinished and later updates remain |
| `spec03-ticket01-test01` | A member opening prices sees all six offerings in Persian with standard and Rush totals and durations |
| `spec03-ticket01-test02` | Initial Catalog contains all fourteen rates and rejects duplicates while allowing equal prices for distinct Degrees |
| `spec03-ticket01-test03` | Bot renders Catalog Persian prices for command and menu button |
| `spec03-ticket01-test04` | Rerunning deployment seeding preserves a PhD thesis price edit and leaves fourteen rates |
| `spec03-ticket03-test01` | A member presents a Price Offer only for their own completed intake while incomplete and foreign Orders stay protected |
| `spec03-ticket03-test02` | Price Offer resolves standard and Rush from stored offering and Degree including Degree-less offerings |
| `spec03-ticket03-test03` | Persisted Price Offer reference survives restart with Persian buttons and no Quote obligations |
| `spec03-ticket03-test04` | Bot renders Persian Price Offer buttons for the offer and both choices |
| `spec03-ticket04-test01` | A stale Price Offer button replaces both options with current terms for the same Order |
| `spec03-ticket04-test02` | A stale selection keeps the Order awaiting selection and replays its replacement retry |
| `spec03-ticket04-test03` | Selection enforces access and rejects unknown choices or mismatched references without exposing terms |
| `spec03-ticket05-test01` | Selecting Rush fixes the Quote and creates separate unpaid Deposit and Final Payment obligations |
| `spec03-ticket05-test02` | Selecting standard from a replacement offer preserves its 801-Star terms and splits 401 and 400 |
| `spec03-ticket05-test03` | Repricing and restart leave a selected Quote and its obligations unchanged when the Order reopens |
| `spec03-ticket05-test04` | Second obligation failure rolls back selection and allows retry |
| `spec03-ticket05-test05` | Selection retries replay the original Quote while conflicting keys and distinct keys create no second Quote |
| `spec03-ticket05-test06` | Database enforces one Quote per Order and one obligation kind per Quote |
| `spec03-ticket05-test07` | Quote terms and obligation amounts cannot be rewritten |
| `spec03-ticket05-test08` | Racing both selection buttons commits exactly one displayed option and its matching obligations |
| `spec03-ticket05-test09` | Racing selection against a Manager edit either requires a fresh choice or fixes the displayed terms |
| `spec03-ticket02-test01` | A Manager edits PhD thesis terms in the dashboard and the Persian prices view shows them after redeployment |
| `spec03-ticket02-test02` | Only an authenticated Manager can save rates and the committed Manager action history is read-only |
| `spec03-ticket02-test03` | A failed history write rolls back the Catalog rate edit and version |
| `spec03-ticket02-test04` | Competing dashboard saves against one version let one advance once and show the other the latest conflict |
| `spec03-ticket02-test05` | Invalid rate edits leave terms version and history unchanged |
| `spec03-bug01-test01` | Order awaiting selection or deposit shows Deposit unpaid |
| `spec03-bug02-test01` | Base price validation and database constraint require at least two Stars |
| `spec03-bug03-test01` | Price Offers are rejected for Orders beyond awaiting selection |
| `spec03-bug04-test01` | Quote and obligation financial fields reject bulk writes and deletion while obligation status remains updateable |
| `spec03-bug05-test01` | Rate validation and the database reject combined Rush totals above 10,000 Stars |
| `spec03-bug06-test01` | Manager dashboard labels Degree and Offering by their titles rather than default object reprs |
| `spec04-ticket01-test01` | Concurrent starts keep one active draft, block another offering and resume the same form |
| `spec04-ticket01-test02` | Submitted university survives restart and cache loss at Degree while invalid input keeps the step and answers |
| `spec04-ticket01-test03` | Wrong step and stale version return the current step while retry replay advances once and conflicts on changed input |
| `spec04-ticket01-test04` | Intake actions require private chat and fresh membership while another Customer cannot read, answer or discard |
| `spec04-ticket01-test05` | Explicit discard allows a fresh form, rejects late old answers and preserves a quoted Order and its obligations |
| `spec04-ticket01-test06` | Persian shop starts intake and a plain Persian message saves the university answer |
| `spec04-ticket01-test07` | Persian aiogram conversation renders shop, intake questions and degree buttons |
| `spec04-ticket01-test08` | Stale intake answer renders a Persian error with the current Degree buttons |
| `spec04-ticket06-test01` | Thesis writing requires university, five Degrees and an unfamiliar Major before the proposal upload prompt |
| `spec04-ticket05-test01` | Paper intake completes for a thesis or research project source using only its chosen file |
| `spec04-ticket05-test02` | Unsupported paper source choice, plain text and missing upload leave the source step incomplete |
| `spec04-ticket05-test03` | Unavailable, wrong-purpose, foreign Customer and foreign Order source references are rejected before an eligible retry succeeds |
| `spec04-ticket05-test04` | Restart keeps the chosen paper source type and private reference while replies omit the private storage path |
| `spec04-ticket05-test05` | Persian paper conversation renders both source choices and upload prompts while rejecting plain text |
| `spec04-ticket04-test01` | Proposal editing requires an available proposal reference for its own Order before asking for comments |
| `spec04-ticket04-test02` | Thesis editing requires an available thesis reference before accepting a comments file alone |
| `spec04-ticket04-test03` | Both editing offerings accept text alone, file alone or both and reject empty comments while keeping the original |
| `spec04-ticket04-test04` | Persian editing conversation accepts document upload and comments |
| `spec04-ticket04-test05` | Resume after proposal upload rejects invalid comments references while keeping the original and completes with distinct references |
| `spec04-ticket03-test01` | Research proposal asks university, project title and study type with ten choices while rejecting an unknown choice |
| `spec04-ticket03-test02` | Research proposal requires a main researcher even when other names are supplied and a blank answer preserves the title and study type |
| `spec04-ticket03-test03` | Other researchers can be supplied or skipped after resume and the researcher names stay with the owning Customer |
| `spec04-ticket03-test04` | Persian research project conversation shows ten choices and a skip control for other researchers |
| `spec04-ticket02-test01` | Thesis proposal intake asks required questions in order, keeps missing values on the same question and saves the title |
| `spec04-ticket02-test02` | All five Degrees keep an unfamiliar Major and preserve the chosen Degree when base prices match |
| `spec04-ticket02-test03` | Thesis proposal offers all ten study types, accepts the unknown choice and rejects unlisted choices without losing the title |
| `spec04-ticket02-test04` | Thesis proposal accepts one or more supervisors and resumes student and supervisors before advisors are supplied or skipped |
| `spec04-ticket02-test05` | Persian thesis proposal conversation renders ordered questions, ten study types and the advisors skip control |
| `spec04-ticket06-test02` | Thesis proposal upload rejects missing, unavailable, wrong-purpose and foreign references then resumes at proposal |
| `spec04-ticket06-test03` | Thesis findings yes requires a findings file, skips data and completes without consent or optional questions |
| `spec04-ticket06-test04` | Thesis findings no asks about data, requires a data file and rejects ineligible references before completing |
| `spec04-ticket06-test05` | Missing promised files never become negative answers and only two explicit negatives reach consent with pricing blocked |
| `spec04-ticket06-test06` | Persian thesis conversation asks findings and data questions with upload prompts |
| `spec04-ticket07-test01` | Synthetic Data terms appear only after two negative answers while refusal, silence and restart keep pricing blocked |
| `spec04-ticket07-test02` | Consent records displayed wording and version with Customer Order and UTC time while stale foreign and non-affirmative responses fail |
| `spec04-ticket07-test03` | A Manager changes current Synthetic Data terms while the accepted Order consent stays read-only and unchanged |
| `spec04-ticket07-test04` | Persian consent conversation renders terms rejects stale agreement and records affirmative consent |
| `spec04-ticket08-test01` | Each eligible form skips instructions and Discount Code independently while thesis writing shows neither |
| `spec04-ticket08-test02` | Extra instructions accept 500 words and reject 501 words and attachments while keeping earlier answers and allowing correction or skip |
| `spec04-ticket08-test03` | Supplied Discount Code is redeemed for the verified Customer through the shared action and shown without reducing Price Offer totals |
| `spec04-ticket08-test04` | Rejected codes allow retry or skip without losing instructions and uncertain or confirmed redemptions never redeem twice |
| `spec04-ticket08-test05` | Persian optional conversation prompts skip rejects attachments and shows redemption |
| `spec04-ticket09-test01` | Completing a master's thesis proposal through the bot shows current standard and Rush totals with durations |
| `spec04-ticket09-test02` | Forged completion flags missing required files and absent consent never create a Price Offer or Quote |
| `spec04-ticket09-test03` | All six offerings complete through the bot with every branch showing current totals and durations |
| `spec04-ticket09-test04` | Resuming a completed form after cache loss allows Rush selection while a new form starts without altering that Order |
| `spec04-ticket09-test05` | Discarded drafts cannot acquire a Quote and selection survives a slower discard race |
| `spec04-ticket09-test06` | Persian completed conversation shows Price Offer and selects Rush |
| `spec05-ticket01-test01` | A new Customer sees zero available and zero allocated Wallet credit in Persian with non-withdrawable explanation |
| `spec05-ticket01-test02` | Grant credit persists owner source scope time and signed ledger while replaying the same source adds nothing |
| `spec05-ticket01-test03` | Invalid grant amounts write no partial records while new credit preserves immutable ledger history |
| `spec05-ticket01-test04` | Wallet shows 60 available and 40 allocated from credited and reserved fixture after a restart |
| `spec05-ticket01-test05` | Wallet derives the Customer from the verified sender checks membership and isolates balances |
| `spec05-ticket02-test01` | A signed-in Manager adds 100 Stars with a reason and the Customer sees traceable Wallet credit and Manager audit |
| `spec05-ticket02-test02` | A signed-in Manager deducts 40 Stars with a reason and the Customer sees 60 available with a traceable ledger debit |
| `spec05-ticket02-test03` | Rejected adjustments from unauthorized users or with blank reasons zero fractional or missing versions leave balance and history unchanged |
| `spec05-ticket02-test04` | Retrying the same adjustment key applies once while changed amount reason actor or version under that key is rejected |
| `spec05-ticket02-test05` | Wallet ledger grant and Manager audit history are read-only in the dashboard |
| `spec05-ticket02-test06` | Audit write failure rolls back credit and debit adjustments without partial Wallet records |
| `spec05-ticket02-test07` | Stale Wallet adjustment is rejected with the latest version and no write |
| `spec05-ticket02-test08` | Deduction uses only unallocated credit and preserves existing allocations |
| `spec05-ticket02-test09` | Two racing 60-Star deductions against 100 available let exactly one succeed and leave 40 |
| `spec05-ticket03-test01` | A signed-in Manager issues a shop-wide 100-Star Discount Code without a deadline and reopens its terms |
| `spec05-ticket03-test02` | Issuing a thesis-writing-only Discount Code displays its deadline in Tehran Solar Hijri time, persists UTC and survives deadline removal |
| `spec05-ticket03-test03` | Multiple selected offerings are allowed and unknown offerings empty selected scopes duplicate codes and non-positive whole-Star amounts are rejected |
| `spec05-ticket03-test04` | Unauthorized users cannot create or edit Discount Codes |
| `spec05-ticket03-test05` | An authorized edit retains the Discount Code identity and a stale edit is rejected with the current terms |
| `spec05-ticket03-test06` | Discount Code issuance and edits commit redacted Manager audit entries |
| `spec05-ticket03-test07` | A failed audit write rolls back Discount Code issuance and edits without partial terms |
| `spec05-ticket04-test01` | Racing intake and Wallet redemption for one 80-Star code grants exactly one Customer 80 credits |
| `spec05-ticket04-test02` | Unknown, expired and already redeemed Discount Codes reject without credit while intake keeps answers for correction or skip |
| `spec05-ticket04-test03` | A ledger write failure leaves the code redeemable and retries bind to one committed result per key |
| `spec05-ticket04-test04` | Grant snapshots amount and scope while later edits or deadline passage neither change it nor reopen redemption |
| `spec05-ticket04-test05` | Confirmed Wallet redemption shows Persian credit, refreshes balance and leaves Price Offer, Quote and installments unchanged |
| `spec05-ticket04-test06` | Intake and Wallet redemption check membership and credit the verified sender only |
| `spec05-ticket05-test01` | Reserving 120 thesis credits from 80 thesis-only and 100 unrestricted allocates 80 and 40 with 120 allocated and 60 available |
| `spec05-ticket05-test02` | Reservation orders eligible grants by fewest offerings then oldest grant then grant ID while treating unrestricted as shop-wide |
| `spec05-ticket05-test03` | Installment reservation caps applied credit returns the Stars remainder preserves the Quote and rejects top-ups and Revision fees |
| `spec05-ticket05-test04` | Resuming an attempt after new credit returns the original split and conflicting details for that attempt are rejected |
| `spec05-ticket05-test05` | Competing reservations and Manager debits lock credit without making available negative |
| `spec05-ticket06-test01` | Manager cannot deduct reserved credit and cancellation before approval releases it |
| `spec05-ticket06-test02` | Expiry before approval releases reserved credit for a separate attempt |
| `spec05-ticket06-test03` | Replaying cancellation or expiry releases nothing twice and leaves other attempts and the ledger intact |
| `spec05-ticket06-test04` | Late release keeps spent settled allocations and pending allocations intact |
| `spec05-ticket06-test05` | Racing a 120-Star reservation and a 61-Star deduction against 180 yields a serial outcome |
| `spec05-ticket07-test01` | Settling 120 Stars posts spends of 80 and 40 against the original allocations |
| `spec05-ticket07-test02` | Partial and full credit settlements commit while an enclosing rollback leaves reservations intact |
| `spec05-ticket07-test03` | Settlement replay with a new retry key posts one spend per allocation and invalid allocation states are rejected |
| `spec05-ticket07-test04` | Reversal after Discount Code deadline restores original grants and replays without extra credit |
| `spec05-ticket07-test05` | Restored credit keeps scope and leaves Quote and installment amounts fixed |
| `spec06-ticket01-test01` | Starting a Rush Deposit shows the Persian funding breakdown and issues a 325 XTR invoice with a unique payload |
| `spec06-ticket01-test02` | Pre-checkout matches the active invoice and approves once while keeping the obligation unpaid without spending |
| `spec06-ticket01-test03` | Cancellation and expiry before approval invalidate the invoice and release scoped credit once |
| `spec06-ticket01-test04` | Racing cancellation or expiry against pre-checkout approval yields one valid outcome |
| `spec06-ticket01-test05` | Racing identical or different Deposit starts keeps one active attempt and resumes its frozen funding after restart |
| `spec06-ticket01-test06` | Checkout refuses missing Quote, foreign Order, paid obligation and departed membership while fully covered credit skips the invoice |
| `spec06-ticket01-test07` | Bot adapter sends the Persian checkout summary and XTR invoice while rejecting slow pre-checkout validation |
| `spec06-ticket02-test01` | A matching Telegram success after membership lapses settles the Deposit once and moves the Order to awaiting review |
| `spec06-ticket02-test02` | Only a verified payer, approved payload, XTR amount and charge ID settle while original funding and evidence stay preserved |
| `spec06-ticket02-test03` | Racing and replaying matching successes settles once while a failed settlement transaction leaves a retryable reservation |
| `spec06-ticket02-test04` | A fully credit-funded Deposit settles directly with one spend and no invoice or charge receipt across retries |
| `spec06-ticket02-test05` | First Deposit settlement preserves prior invitation attribution and keeps a cutoff that rejects later attribution after refunds |
| `spec06-ticket03-test01` | An uncertain approved attempt stays pending across restart and blocks cancellation expiry and replacement checkout |
| `spec06-ticket03-test02` | Unmatched successful payment evidence records pending reconciliation cases independently of membership without financial effects |
| `spec06-ticket03-test03` | Conflicting payment evidence preserves the accepted receipt and settled obligation while separate conflicts add no second effect |
| `spec06-ticket03-test04` | Later verified success settles a pending attempt once resolves its matching case and leaves unresolved conflicts with no Manager manual control |
| `spec06-ticket04-test01` | Wallet top-up rejects invalid amounts and shows 100 Stars with zero applied credit and a 100 XTR invoice |
| `spec06-ticket04-test02` | Racing top-up and Deposit keeps one active attempt while reopening the same top-up resumes its amount and payload |
| `spec06-ticket04-test03` | Top-up approval leaves the balance unchanged and verified success records one receipt and unrestricted grant atomically |
| `spec06-ticket04-test04` | Top-up creates no Order settlement or Referral Reward and conflicting receipts enter reconciliation without extra credit |
| `spec06-ticket05-test01` | Final Payment starts only for a ready Order and shows the fixed installment funding |
| `spec06-ticket05-test02` | A fully credit-funded Final Payment settles directly and queues one version-bound release request |
| `spec06-ticket05-test03` | A verified XTR Final Payment settles after membership lapses and leaves one pending release request |
| `spec06-ticket05-test04` | An attributed Customer earns one 100-Star Referral Reward per settled Order linked to its settlement and grant |
| `spec06-ticket05-test05` | Racing and replaying Final Payment settles once and reward or release failures roll back settlement |
| `spec06-ticket06-test01` | Revision fee checkout shows 100 and 350 Stars with zero applied credit and issues XTR invoices despite Wallet balance |
| `spec06-ticket06-test02` | Revision fee checkout rejects free settled inaccessible and mismatched requests and shares the active attempt guard |
| `spec06-ticket06-test03` | Revision fee approval stays unpaid and verified success settles fee and receipt atomically without confirmation |
| `spec06-ticket06-test04` | Revision fee replay changes nothing and a distinct charge enters reconciliation without other payment effects |
| `spec07-ticket01-test01` | Concurrent first requests and a restart keep one stable configured invitation link per Customer |
| `spec07-ticket01-test02` | Persian invitation and statistics menu labels route to Referrals views through the bot adapter |
| `spec07-ticket01-test03` | Invitation and statistics views check membership each time and derive the Customer from the sender |
| `spec07-ticket01-test04` | Statistics show invited Customers and earned Stars from Referrals after spending while isolating other Customers and logs |
| `spec07-ticket02-test01` | Invitation attribution rejects reciprocal and transitive invitation cycles while preserving accepted invitations |
| `spec07-ticket02-test02` | Racing reciprocal invitations never create a cycle and accept one direction per pair |
| `spec07-ticket02-test03` | Invitation link entry keeps the signed-in Customer, attributes the inviter with UTC time and grants no Wallet credit |
| `spec07-ticket02-test04` | Failed access checks, unknown tokens and self-links create no attribution and leave the Customer eligible |
| `spec07-ticket02-test05` | Replaying the original link or opening a replacement link preserves the first inviter, time and counts |
| `spec07-ticket02-test06` | Checkout and pre-checkout approval leave attribution open until the first Deposit settles and closes eligibility on another Order |
| `spec07-ticket03-test01` | Concurrent reciprocal invitations serialize on the pair without waiting for unrelated Customers and never form a cycle |
| `spec07-ticket03-test02` | Two eligible inviters racing for one Customer leave one winner and replay preserves attribution time |
| `spec07-ticket03-test03` | Racing both invitations against an external first Deposit settles once and keeps only the winning outcome |
| `spec07-ticket03-test04` | Racing both invitations against a fully Wallet-funded first Deposit settles once and keeps only the winning outcome |
| `spec07-ticket03-test05` | Refunding the first Deposit keeps the original cutoff and blocks new links after restart |
| `spec07-ticket04-test01` | A real invitation before Deposits earns 200 Stars from two Final Payments and shows in Persian statistics |
| `spec07-ticket04-test02` | Referral Rewards link each Order to its Final Payment and distinct grant while strangers and indirect inviters earn nothing |
| `spec07-ticket04-test03` | Racing and replaying both Final Payment modes keeps one reward per Order and rolls back a failed reward write |
| `spec07-ticket04-test04` | Link opening, Deposit settlement, top-up, paid Revision and redelivery add no Referral Rewards |
| `spec07-bug01-test01` | Concurrent disjoint invitation races leave exactly one new invitation and no cycle |
| `spec07-bug02-test01` | Already-attributed Customer link openings return the existing attribution without loading the invitation graph |
| `spec08-ticket01-test01` | The Manager sees each settled Order once while its Customer sees awaiting review in Order history |
| `spec08-ticket01-test02` | The Manager sees the current Order version, latest answers and selected Quote with its settled funding |
| `spec08-ticket01-test03` | Manager review shows the applicable thesis evidence and audits each authorized source download |
| `spec08-ticket02-test01` | Editing the title during intake keeps earlier answers and the current step after restart and remains available through Price Offer presentation |
| `spec08-ticket02-test02` | Title edits while awaiting Deposit and review keep the Rush Quote, funding and both Customer and Manager views current |
| `spec08-ticket02-test03` | Title edits require membership, ownership, thesis proposal writing and an editable state without changing rejected Orders |
| `spec08-ticket02-test04` | Racing two title edits from one version commits one change, returns the latest version to the loser and replays or rejects the winning key safely |
| `spec08-ticket02-test05` | Title edit prompt asks in Persian and returns to the current intake step |
| `spec08-ticket02-test06` | The edit prompt returns to the current intake step, rejects stale prompts and returns Order detail after review |
| `spec08-ticket03-test01` | A Manager accepts a reviewed Rush Order with a deadline 72 hours later shown in Tehran Solar Hijri time |
| `spec08-ticket03-test02` | Order acceptance requires a Manager, rejects unpaid Orders and returns the latest version for stale reviews |
| `spec08-ticket03-test03` | Racing a title edit against acceptance requires fresh review when the edit wins and locks the title when acceptance wins |
| `spec08-ticket03-test04` | An identical acceptance retry returns the original commitment while a fresh key cannot move the deadline or duplicate audit |
| `spec08-ticket03-test05` | Audit failure rolls back acceptance and leaves the Order editable in review |
| `spec08-ticket04-test01` | A Manager declines a settled Order from the dashboard and the Customer sees a declined Order with a pending refund |
| `spec08-ticket04-test02` | Decline requires a Manager, rejects unpaid and accepted Orders, and returns the latest review version without opening a refund |
| `spec08-ticket04-test03` | Declining records one pending portion per original Wallet allocation or Telegram receipt and enforces source uniqueness |
| `spec08-ticket04-test04` | Replaying a decline returns the original decision and a fresh key creates no duplicate work, portions or audit |
| `spec08-ticket04-test05` | Audit or work persistence failure rolls back the decline, refund portions and audit atomically |
| `spec08-ticket04-test06` | Racing acceptance and decline on one version commits exactly one decision, audit and its side effect |
| `spec08-ticket05-test01` | A declined Wallet-funded Deposit restores each grant's credit once, keeps the original spends and completes without a Telegram refund |
| `spec08-ticket05-test02` | Wallet restoration and completion evidence roll back together on write failure, then retry and replay restore nothing extra |
| `spec08-ticket05-test03` | Mixed Deposit Wallet work restores only the 100 credit and leaves 325 external Stars pending with separate Manager progress |
| `spec08-ticket05-test04` | Order Manager detail shows the restored Wallet amount and its ledger evidence |
| `spec08-ticket05-test05` | Manager refund pages render the restored amount and ledger entry evidence |
| `spec08-ticket06-test01` | A declined Stars-only Deposit refunds the original payer after membership loss once with confirmation evidence |
| `spec08-ticket06-test02` | Confirmed transient refund failures stay pending and retry after queue loss while exhausted attempts show to the Manager |
| `spec08-ticket06-test03` | A mixed Deposit timeout restores the credit and shows 325 pending verification without replaying the refund |
| `spec08-ticket06-test04` | Refund reconciliation completes confirmed charges, retries unapplied charges and ignores unrelated evidence |
| `spec08-ticket06-test05` | Refund marks complete only at exactly 425 with Manager evidence and Customer result but no fulfillment |
| `spec08-bug01-test01` | Uncertain refund verification is scheduled through the production dispatcher with independent backoff and leasing |
| `spec08-bug01-test02` | An uncertain refund recovers through the production dispatcher after verification backoff |
| `spec08-ticket06-test06` | A mixed Deposit timeout after Telegram applies the refund reconciles once with Manager and Customer views |
| `spec08-bug03-test01` | Stale unsuccessful refund evidence cannot overwrite an in-flight refund claim |
| `spec08-bug03-test02` | Concurrent reconciliation workers with delayed Telegram responses cannot overwrite an in-flight refund claim |
| `spec09-ticket01-test01` | An oversized Telegram document is rejected with a Persian smaller-file prompt while the exact limit advances |
| `spec09-ticket01-test02` | Unsafe and malformed uploads are rejected and quarantined while truncated downloads stay unavailable |
| `spec09-ticket01-test03` | Accepted uploads persist verified bytes with metadata, ownership checks and authorized Manager review access |
| `spec09-ticket01-test04` | A storage write failure leaves no reference or advancement and retries without duplicating |
| `spec09-ticket01-test05` | Document registration binds version and revision to the owning Order |
| `spec09-ticket02-test01` | A Customer upload queues one pending mirror and rollback schedules no copy |
| `spec09-ticket02-test02` | The worker mirrors exact validated bytes to the staff channel with a redacted caption |
| `spec09-ticket02-test03` | Completed mirrors do not repeat and a second document gets a distinct copy without counting as delivery |
| `spec09-ticket02-test04` | Exhausted mirrors stay visible and only an audited Manager retry resends |
| `spec09-ticket02-test05` | Withdrawn or quarantined documents produce no outgoing bytes and failed mirrors leave fulfillment eligible |
| `spec09-ticket02-test06` | Mirror persistence, redacted delivery, audited retry and availability checks work at the Django seam |
| `spec09-ticket03-test01` | A Manager uploads a complete accepted Order ZIP while unauthorized, unaccepted, unconfirmed Revision and stale submissions are rejected and consent is shown |
| `spec09-ticket03-test02` | A 50,000,000-byte ZIP is accepted while 50,000,001 bytes is rejected with a Persian smaller-file request and no side effects |
| `spec09-ticket03-test03` | Unsafe archives are rejected and quarantined without creating archives, mirrors or work |
| `spec09-ticket03-test04` | All six offerings require main PDF and DOCX, slide offerings require separate PDF and HTML slides, and paper accepts just its two files |
| `spec09-ticket03-test05` | The original ZIP is verified in private storage with one mirror and a redacted audit while a revised archive keeps its own version and Revision link |
| `spec09-ticket03-test06` | Racing two uploads for one version lets one archive win while identical retries return it and replacements cannot change bytes or schedule another copy |
| `spec09-ticket03-test07` | Manager consent view guards, archive safety and format checks, mirror and audit evidence, revision links and retries work at the Django seam |
| `spec09-ticket04-test01` | Original readiness denies payment and release before marking and rejects unavailable archives, stale versions and unauthorized actions without changing the Order |
| `spec09-ticket04-test02` | A failed private mirror does not block original readiness, the owner sees the Persian ready status and fixed payment while exactly one required notice is queued even with optional notifications disabled |
| `spec09-ticket04-test03` | Readiness commits its transition, notice and audit atomically, rolls back on notice enqueue failure, retries a later Telegram outage and deduplicates repeated or concurrent actions |
| `spec09-ticket04-test04` | Notice receipt and checkout approval alone never release bytes while Stars and Wallet settlements each queue one release for the registered original archive and revised archives reopen nothing |
| `spec09-ticket04-test05` | Manager readiness guards, mirror-independent original transition with required notice and audit, rollback and outage retry, original-archive releases on Stars and Wallet settlements, and revised-archive non-reopening work at the Django seam |
| `spec09-ticket05-test01` | Paid release waits for membership and an inconclusive membership check retries without sending bytes |
| `spec09-ticket05-test02` | Rejoined Customer retrieves the pending version once while concurrent retrieval and queued release cannot duplicate the initial send |
| `spec09-ticket05-test03` | Release and retrieval reject unauthorized, mismatched, unpaid, non-delivery, unavailable and tampered files without sending bytes |
| `spec09-ticket05-test04` | Definite send failure keeps paid release pending without evidence and a failed staff mirror does not block Customer delivery |
| `spec09-ticket05-test05` | Sent ZIP matches the Manager upload and confirmed delivery records Telegram evidence and timestamp without replay duplication |
| `spec09-ticket05-test06` | Delivery evidence, failover retry, rejected targets, membership waiting and retrieval work at the Django seam |
| `spec09-ticket06-test01` | A lost Telegram response records an uncertain delivery attempt and leaves the paid Order pending without delivery evidence |
| `spec09-ticket06-test02` | Replaying recovered uncertain work or retrieving it sends nothing and shows the Manager the duplicate-message risk |
| `spec09-ticket06-test03` | Unauthorized resend is denied and racing authorized resends confirm once with a redacted audit while retaining the uncertain attempt |
| `spec09-ticket06-test04` | Controlled resend and Customer redelivery repeat release checks for departure, tampering and deletion then send retained bytes unchanged |
| `spec09-ticket06-test05` | First confirmed original resend stays the eligibility start across later redelivery and a confirmed revised version |
| `spec09-ticket06-test06` | Uncertain attempts, replay refusal, controlled resend authorization and audit, and repeated release checks work at the Django seam |
| `spec09-ticket07-test01` | Repeated retention reviews keep retained versions accessible past the free Revision month and show channel copy status |
| `spec09-ticket07-test02` | Authorized deletion atomically records deletion, blocks access, cancels queued work and audits redacted while unrelated documents stay accessible |
| `spec09-ticket07-test03` | Deletion blocks leased release and queued mirror workers, denied retrieval and resend, and tracks an in-flight channel copy for removal |
| `spec09-ticket07-test04` | Deletion removes private bytes and requests channel copy removal while unresolved Telegram outcomes stay visible and retry without claimed success |
| `spec09-ticket07-test05` | Restored pre-deletion snapshot bytes and stale jobs stay blocked after reapplying deletion records while an unrelated retained archive is retrievable |
| `spec09-ticket07-test06` | Retention review, deletion authorization and audit, cleanup failures, deletion races and restore reapply work at the Django seam |
| `spec10-ticket01-test01` | A Customer submits nonblank revision text from delivered Order history and receives the eligibility result |
| `spec10-ticket01-test02` | Revision accepts a validated Word document and rejects empty disguised oversized and foreign-Order submissions without side effects |
| `spec10-ticket01-test03` | Revision denies foreign Customers lapsed or uncertain membership and Orders without a confirmed original send |
| `spec10-ticket01-test04` | Revision adds one Solar Hijri month at the Tehran wall time and keeps redelivery from moving the cutoff |
| `spec10-ticket01-test05` | Revision charges the offering fee for late or previously claimed requests while leaving Orders and Quotes intact |
| `spec10-ticket01-test06` | Racing revision submissions commits one open request and at most one free claim while replay is idempotent and changed input conflicts |
| `spec10-ticket02-test01` | Late and timely additional Revision requests require the offering fee through checkout with zero applied credit |
| `spec10-ticket02-test02` | Revision checkout refuses free settled foreign and tampered requests while resuming or sharing the active attempt guard |
| `spec10-ticket02-test03` | Revision fee stays due through pre-checkout approval and settles after membership lapses without starting a deadline |
| `spec10-ticket02-test04` | Revision fee replay records one receipt and settlement while a conflicting charge enters reconciliation without other effects |
| `spec10-ticket02-test05` | Bot renders Revision fee checkout invoice and history confirmation views |
| `spec10-ticket03-test01` | A Customer replaces Revision text with a Word document then text while retaining every version |
| `spec10-ticket03-test02` | Paid Revision amendments preserve fee, payment reference and settlement before and after payment |
| `spec10-ticket03-test03` | Revision amendments recheck access and reject invalid content without advancing the version |
| `spec10-ticket03-test04` | Concurrent Revision amendments choose one version, conflict with the latest, and keep retries idempotent |
| `spec10-ticket03-test05` | Confirmed and delivered Revisions reject amendments including stale bot actions while preserving content and deadline |
| `spec10-ticket04-test01` | Manager inspects current request and version history and opening a document is audited without contents |
| `spec10-ticket04-test02` | Confirmation requires a free Revision or settled fee and keeps a timely free Amendment after the cutoff |
| `spec10-ticket04-test03` | Racing a Revision amendment against confirmation preserves reviewed content or requires fresh review |
| `spec10-ticket04-test04` | Confirmation commits the reviewed version and exact 96-hour deadline shown in Tehran Solar Hijri time on dashboard and history |
| `spec10-ticket04-test05` | Replaying confirmation and racing two Managers records one transition and preserves deadlines |
| `spec10-ticket05-test01` | Manager registers a revised ZIP for a confirmed Revision, rejects invalid uploads and preserves earlier versions |
| `spec10-ticket05-test02` | Marking revised files ready queues release once, keeps the Revision open and retries a failed mirror |
| `spec10-ticket05-test03` | Revised release rechecks membership, checksum, deletion and Revision state before every send and controlled resend recovers an unknown outcome |
| `spec10-ticket05-test04` | Confirmed revised delivery closes only the matching Revision, records Telegram evidence, replays once and shows the delivered version in Order history |
| `spec10-ticket05-test05` | Free and paid Revisions preserve Order, Quote, installments, reward and evidence history and never start another free month |
| `spec10-bug01-test01` | Stale Revision amendment actions and prompts reject a delivered Revision without modifying a newer same-version Revision |
| `spec10-bug02-test01` | Returning from a Revision prompt routes the next answer exclusively to a newly started intake |
| `spec10-bug03-test01` | A settled paid Revision amendment hides the payment button while an unpaid Revision keeps it |
| `spec10-bug04-test01` | Long Revision text shows a bounded preview in Order history and detail, opens separately, and sends valid split Telegram messages |
| `spec11-ticket01-test01` | Password-only sign-in cannot open a protected dashboard page before MFA |
| `spec11-ticket04-test01` | Document downloads authorize session, target and document version and audit exact unchanged bytes |
| `spec11-ticket04-test02` | Order detail shows selected Quote, Deposit and Final Payment separately with funding, instructions, documents and consent |
| `spec11-ticket04-test03` | Order decisions accept with deadline, reject stale review with latest version and show source-matched refund progress |
| `spec11-ticket04-test04` | Delivery upload shows missing formats, readiness preserves Final Payment gate and failed delivery recovers from Order detail |
| `spec11-ticket04-test05` | Latest Revision confirmation, 96-hour deadline, revised upload and Audit are connected from Order detail |
| `spec11-ticket01-test02` | MFA throttling locks at the limit, recovers after the delay, and expired sessions are rejected |
| `spec11-ticket01-test03` | Two named Managers sign in with MFA, get secure HttpOnly cookies, full access, and logout invalidates sessions |
| `spec11-ticket01-test04` | Forged writes without valid CSRF fail and valid submissions derive the actor from the session |
| `spec11-ticket01-test05` | Successful sign-in is audited to the Manager with time, target, operation and correlation key without secrets or tokens |
| `spec11-ticket01-test06` | Caddy exposes only the dashboard over public HTTPS and blocks the private bot interface and files |
| `spec11-ticket01-test07` | Manager MFA provisioning configures a named Manager while an unconfigured Manager cannot sign in |
| `spec11-ticket02-test01` | A failed audit write rolls back a dashboard rate change and retrying the same change commits both |
| `spec11-ticket02-test02` | Price edits, Order decisions and recovery actions are traced by correlation key and identical retries commit once |
| `spec11-ticket02-test03` | Audit details, error logs and private channel captions redact sensitive input while preserving safe identifiers |
| `spec11-ticket02-test04` | Direct, bulk and forged edits to audit and financial history or lifecycle flags are blocked while authorized actions still work |
| `spec11-ticket03-test01` | Two Managers editing the same Customer version preserve the winning edit, show the latest version and allow reviewed resubmission |
| `spec11-ticket03-test02` | Saving a valid display name reloads the record with redacted audit while overlong input makes no change |
| `spec11-ticket03-test03` | Profile edits reject forged identity, Deposit, Wallet and invitation attribution changes while keeping links intact |
| `spec11-ticket03-test04` | Customer records follow each owned Order and distinguish inviter, invited Customers, Referral Rewards and empty history |
| `spec11-ticket05-test01` | A Manager reprices one Degree from the dashboard while a selected Quote stays fixed and a stale Price Offer requires reselection |
| `spec11-ticket05-test02` | A Manager issues and edits a restricted Discount Code from the dashboard while Wallet redemption rules and existing grant scope stay intact |
| `spec11-ticket05-test03` | A Manager updates terms and support contacts shown by the Persian bot and changes Synthetic Data terms without rewriting prior consent |
| `spec11-ticket05-test04` | Invalid and stale configuration edits are rejected while failed audit writes roll back settings and identical retries commit once |
| `spec11-ticket06-test01` | Manager debit against reserved credit is rejected while a partial debit and compensating credit keep the original grant |
| `spec11-ticket06-test02` | Adjustment validation rejects blank reasons and non-whole amounts while a compensating credit keeps the original ledger entry and grant |
| `spec11-ticket06-test03` | Adjustment audit traces a redacted change and a failed audit write rolls back credits and debits |
| `spec11-ticket06-test04` | Adjustment retries commit once, changed input conflicts, stale edits show latest balance and racing debits never overspend |
| `spec11-ticket07-test01` | Forged attempts to disable readiness or remove its required Customer recipient are rejected |
| `spec11-ticket07-test02` | Saving a Persian notification policy displays RTL text and Tehran schedule and schedules only intended recipients |
| `spec11-ticket07-test03` | Disabling optional notifications suppresses optional sends while an Order readiness notice remains queued for its owner |
| `spec11-ticket07-test04` | Notification policy rejects invalid schedules and empty messages and stale edits while accepted changes commit redacted audit with idempotent retries |
| `spec11-ticket07-test05` | Editing notification policy preserves prior send outcomes and rolled-back readiness replays without duplicate work |
| `spec11-ticket08-test01` | A retry request for an already completed notice is rejected without changing the notice or recording recovery |
| `spec11-ticket08-test02` | Notification attempt history shows the intended recipient, attempt times, outcomes and safe failure details without exposing message contents or tokens |
| `spec11-ticket08-test03` | Notification failure respects retry delay, exhaustion is visible and manual retry retains failure and success outcomes without changing policy |
| `spec11-ticket08-test04` | Concurrent retry requests and worker restart produce a single successful send and no send after recorded completion |
| `spec11-ticket08-test05` | Manual readiness retry records the initiating Manager and correlation key without changing installments, policy or delivery evidence |
| `spec11-ticket09-test01` | Overdue Revision links to its exact Revision version with a Tehran Solar Hijri deadline |
| `spec11-ticket09-test02` | Outstanding amounts separate purposes, show applied credit and remaining Stars, and omit settled amounts |
| `spec11-ticket09-test03` | Pending refunds show only unresolved portions and link the original Deposit until complete |
| `spec11-ticket09-test04` | Unfulfilled Orders, overdue Orders and overdue Revisions follow deadlines around the controlled clock |
| `spec11-ticket09-test05` | Work lists filter mixed records by state and deadline and are backed by indexes |
| `spec11-ticket10-test01` | Adjacent Tehran dates count each external Stars receipt once across midnight |
| `spec11-ticket10-test02` | External Stars receipts reject reversed and invalid Solar Hijri ranges |
| `spec11-ticket10-test03` | Gross external Stars come from verified receipts across all payment purposes |
| `spec11-ticket10-test04` | External refunds reduce net Stars once in the Tehran range where they complete |
| `spec11-ticket10-test05` | Dashboard Stars totals reconcile to linked read-only receipts and refund portions |
| `spec11-ticket11-test01` | Mixed Wallet and external Deposit settles once while top-ups add no settled value |
| `spec11-ticket11-test02` | Wallet-funded Final Payment and paid Revision fee appear under their own purposes and sources |
| `spec11-ticket11-test03` | Completed Wallet and external reversals reduce their original Deposit purpose and source in occurrence periods |
| `spec11-ticket11-test04` | Settled value subtotals link to signed settlements and reversals that reconcile |
| `spec11-ticket11-test05` | Repeated refund confirmation keeps settled totals once and the report stays read-only |
| `spec11-ticket12-test01` | Reserved top-up shows 100 outstanding credit with 100 net receipts and zero settled value |
| `spec11-ticket12-test02` | Settled mixed Deposit shows 425 receipts and settled value with zero outstanding credit |
| `spec11-ticket12-test03` | Refunded Deposit restores 100 credit while keeping its original grant restrictions visible |
| `spec11-ticket12-test04` | Reopened earlier cutoffs keep original totals after refund and later spending while the credit report stays read-only |
| `spec11-ticket12-test05` | Outstanding credit includes opening balance and linked Discount Code, Referral Reward and Manager adjustment grants |
| `spec11-bug01-test01` | Manual retry after a recorded successful outcome is rejected while normal completion recovers without another send |
| `spec11-bug02-test01` | Editing a pending notification policy supersedes old scheduled work and delivers only to the current recipient |
| `spec11-bug02-test02` | Worker skips stale policy-version work before sending while current policy work delivers |
| `spec12-ticket01-test01` | Fresh deployment exposes only the dashboard and static assets over HTTPS and blocks the private bot interface |
| `spec12-ticket01-test02` | Compose starts the full stack with one isolated poller, aiogram in the poller image and a separate DRF credential |
| `spec12-ticket01-test03` | Test and production deployments use distinct tokens, channels, databases, queues and storage with synthetic test markers |
| `spec12-ticket01-test04` | Two outbox jobs submit after startup and its first dispatch cycle, complete through Valkey and survive a server recreation with the private file |
| `spec12-ticket01-test05` | Documented commands start the stack and persistent database and document volumes survive recreation |
| `spec12-ticket02-test01` | Preflight rejects a bot without administrator access to the configured public channel and withholds launch readiness |
| `spec12-ticket02-test02` | Preflight rejects missing or identical credentials and channel IDs while keeping secrets out of output |
| `spec12-ticket02-test03` | Preflight rejects an inaccessible channel and records a required private access review |
| `spec12-ticket02-test04` | Preflight verifies bot terms, support contacts and payment help |
| `spec12-ticket02-test05` | Preflight requires a named Manager who can sign in with MFA |
| `spec12-ticket02-test06` | Preflight verifies six offerings and the initial master's thesis proposal Base Price of 700 Stars |
| `spec12-ticket02-test07` | Redeploy after a dashboard rate edit preserves 710 Stars, fresh Price Offer, catalog rows and one receiver |
| `spec12-ticket02-test08` | Deployment guide covers preflight, Manager setup, catalog initialization and redeployment procedure |
| `spec12-ticket03-test01` | Paid Customer leaving the public channel before ZIP release blocks access and records redacted launch workflow evidence |
| `spec12-ticket03-test02` | Declining a mixed 425-Star Deposit restores 100 restricted Wallet credits and completes one 325-Star refund in launch evidence |
| `spec12-ticket03-test03` | A timely free Revision is confirmed with a 96-hour deadline and revised files deliver under the same Order without another Final Payment |
| `spec12-ticket03-test04` | Launch workflows stop when production resources are selected and write redacted failure evidence |
| `spec12-ticket03-test05` | Launch checklist and deployment guide document isolated workflows, evidence redaction, failures and reruns |
| `spec12-ticket04-test01` | Stalled poller is distinguished from successful empty polls and health recovers in both directions |
| `spec12-ticket04-test02` | PostgreSQL, dispatch and worker interruptions are detected independently and recover with a completed job |
| `spec12-ticket04-test03` | Operational measurements match known event times, file sizes, latency and send outcomes with documented units and windows |
| `spec12-ticket04-test04` | Low temporary disk and nearly full persistent volume identify their storage and clear when capacity returns |
| `spec12-ticket04-test05` | Operational diagnostics are private and redact Customer data, payment payloads, document names and credentials |
| `spec12-ticket04-test06` | Poller heartbeat and dispatcher progress are recorded and the operations guide documents metrics, failures, capacity and worker scaling |
| `spec12-ticket04-test07` | Pre-checkout requests record checkout response latency samples used by operational measurements |
| spec12-ticket05-test01 | Slow upload does not delay synchronous pre-checkout answer and unfinished validation is rejected within ten seconds |
| \spec12-ticket05-test02\ | Streaming transfer admission rejects low disk and memory limits, bounds concurrency, cleans interrupted partials and registers intact files |
| \spec12-ticket05-test03\ | Transfer limits accept exact 20 MB Customer downloads and 50 MB outgoing ZIPs and reject above each limit without advancing intake or marking the Order ready |
| \spec12-ticket05-test04\ | Telegram throttling honors retry delay, failed releases stay pending and back off, and exhausted sends surface to a Manager |
| \spec12-ticket05-test05\ | Backlog scenario records workload, resource limits and metrics, adds workers to drain queues while checkout stays responsive and one poller remains |
| \spec12-ticket05-test06\ | Load scenarios refuse production resources, write redacted evidence and deployment guides document limits, scenarios, worker scaling and one poller |
| `spec12-ticket06-test01` | Interrupted upload preserves the cutoff and age of the last usable recovery point |
| `spec12-ticket06-test02` | A missed run warns before 24 hours and only successful verification clears the warning |
| `spec12-ticket06-test03` | Coordinated capture rejects a changed file and the verified encrypted set agrees with PostgreSQL |
| `spec12-ticket06-test04` | A deletion after capture is encrypted and independently recoverable without the original database |
| `spec12-ticket06-test05` | Isolated verification rejects missing, corrupted and undecryptable recovery sets and falls back to the previous point |
| `spec12-ticket06-test06` | Twice-daily capture and independent half-hourly off-host freshness checks are scheduled with failure alerts |
| `spec12-ticket06-test07` | Private bytes are archived at the path retained in the File Reference |
| `spec12-ticket07-test01` | A File Reference deleted after the recovery point stays inaccessible after restore |
| `spec12-ticket07-test02` | Restored configuration stays inert and business records remain isolated and read-only |
| `spec12-ticket07-test03` | Only File References with matching private bytes survive document recovery |
| `spec12-ticket07-test04` | Restore distinguishes valid 801-Star Quote splits and Wallet balances from corrupted records |
| `spec12-ticket07-test05` | Recovery evidence identifies the Manager and outstanding exceptions without disclosing private details |
| `spec12-ticket08-test01` | A post-backup charge without a restored attempt blocks the affected Customer's checkout |
| `spec12-ticket08-test02` | A verified Final Payment on a later Stars page settles with one Wallet debit and Referral Reward |
| `spec12-ticket08-test03` | An overlapping Stars page keeps the recovery unresolved without applying partial evidence |
| `spec12-ticket08-test04` | Refund recovery verifies Telegram evidence before retry and preserves completed Wallet portions |
| `spec12-ticket08-test05` | A conflicting Stars charge stays quarantined when earlier Checkout and successful payment updates are replayed |
| `spec12-ticket08-test06` | Recovery rebuilds pending Inbox and Outbox work from PostgreSQL into an empty broker |
| `spec12-ticket08-test07` | A post-backup external refund without a restored refund obligation holds the affected payment |
| `spec12-ticket08-test08` | An unverified durable payment update is preserved for review without blocking later non-payment updates |
| `spec12-ticket08-test09` | A different Telegram bot cannot provide evidence to reconcile or reopen the restored deployment |
| `spec12-ticket08-test10` | A refund queued after recovery cannot send against a quarantined charge |
| `spec12-ticket09-test01` | A recovery drill fails if an unresolved refund is replayed |
| `spec12-ticket09-test02` | Recovery evidence measures both targets and counts actual loss separately |
| `spec12-ticket09-test03` | An isolated restore enforces deletions, flags a missing file and verifies the financial baseline |
| `spec12-ticket09-test04` | One recovered receiver serves only the owning member and repeats no financial effect |
| `spec12-ticket09-test05` | Meeting both recovery targets cannot pass a drill without verified cutover and alert rerun |
| `spec12-ticket10-test01` | An upgrade cannot migrate without a verified restorable recovery point |
| `spec12-ticket10-test02` | Unknown compatibility with running processes blocks migration even with a verified recovery point |
| `spec12-ticket10-test03` | A compatible migration rolls app images and hands a pending Telegram update to one receiver |
| `spec12-ticket10-test04` | A failed Order check rolls back the image while retaining schema, Manager pricing and one refund |
| `spec12-ticket10-test05` | An incompatible rollback pauses the deployment, restores and reconciles before resuming the old image |
| `spec12-ticket10-test06` | A release decision blocks production traffic when required rehearsal evidence is missing or failed |
| `spec12-ticket10-test07` | Upgrade and rollback rehearsal runbook and release decision evidence are documented |
