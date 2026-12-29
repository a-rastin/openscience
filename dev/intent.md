# Intent: Open Science (اوپن ساینس)

Status: Agreed

## Problem

Students and researchers ordering academic writing or editing need to know what to supply, what they will pay, when the work is due and how to request changes. A Manager needs to match those commitments to the correct documents and payments, even when prices change while an Order is in progress.

## Proposed outcome

A Customer can use a Persian-language Telegram bot to place an Order, compare standard and Rush delivery, pay in two installments, track progress, receive the files and request a Revision. The Manager can follow the same Order from intake through delivery and see which commitments remain outstanding.

All six offerings include payment, delivery and Revision at launch. Customers can commission a thesis proposal, a research project proposal or a thesis, request editing of an existing proposal or thesis, or commission a paper based on either a thesis or a research project. The paper form accepts either source.

For example, a master’s student choosing Rush for a thesis proposal at the initial prices sees a total of 850 Stars and a three-day turnaround. Selecting that option fixes two payments of 425 Stars each. A later price increase leaves both payments unchanged, even if the student has yet to pay the Deposit. The three days begin when the Manager accepts the Order.

## Affected users and systems

- Customers use the bot for the shop, order history, Wallet, invitations, prices, terms and support. The public Telegram channel is required for access. Support is available through Telegram and email.
- Managers use the dashboard to review Orders, set prices and turnaround times, track both payments, upload files and handle Revisions. They also manage Customers, promotions, referral rewards and notifications, and review revenue and Manager activity.
- The backend on a private server keeps order history, payments and documents together. Telegram handles Stars payments and file delivery. Private storage and a separate private Telegram channel hold documents.

## Constraints

### Access and intake

- Check public channel membership on every use of the bot. Customers who leave after paying must rejoin to access their files. Time spent waiting for first delivery does not consume the free Revision period.
- Accept every Major at each listed Degree. For thesis writing and thesis proposal writing, each Degree has its own Base Price, even when two prices initially match.
- If a thesis Customer has neither findings nor data, require explicit consent before using Synthetic Data. The Manager labels the documents manually before delivery. The bot sends the files unchanged.

### Pricing and payment

- If either total changes before selection, present both options again. Record the Deposit and Final Payment separately against the selected Quote. Split the total equally, assigning any odd Star to the Deposit. An 801-Star Quote requires 401 Stars up front and 400 at completion.
- Accept external payments and Wallet top-ups only in Telegram Stars. Wallet credit is non-withdrawable and usable only at Open Science. Apply eligible credit toward either installment and collect the remainder in Stars. For a 425-Star installment with 100 eligible credits, collect 325 Stars.
- Each Discount Code grants a fixed amount of Wallet credit and can be redeemed only once across all Customers. The Manager can set a redemption deadline and limit eligible offerings. The credit retains the offering restrictions after redemption. A thesis-only code cannot fund a proposal. The Quote stays fixed.
- Give each Customer a personal invitation link. Credit the inviter’s Wallet with 100 Stars after each successful Final Payment by an invited Customer, including repeat Orders. Wallet top-ups and paid Revisions earn no Referral Reward.

### Review, delivery and revisions

- After the Deposit, show the Order as awaiting review. The Customer can edit the thesis proposal title until Manager Acceptance. Acceptance starts the agreed turnaround. If the Manager declines, refund the full Deposit to its original payment sources.
- Notify the Customer when the files are ready. Release the ZIP archive after Final Payment. Include PDF and editable Word documents for every Order, plus PDF and HTML slides for proposals and theses.
- Allow one free Revision per Order requested within one month of successful delivery. The submission date determines eligibility, even if the Manager confirms later. Additional or late Revisions cost 100 Stars for proposals and 350 Stars for theses and papers.
- Customers can amend their Revision request as text or a Word file until the Manager confirms it. Confirmation starts the four-day turnaround.

## Open questions

No unresolved questions from the intent interview.
