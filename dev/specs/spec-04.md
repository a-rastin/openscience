# Spec-04: Resumable intake for all six offerings

## Order of work

1. Save the current question and validated answers for one draft per Customer.
2. Collect the required answers and private document references for each offering.
3. Validate completion and consent before presenting a Price Offer.

## Implementation Decisions

Resume from PostgreSQL after restart or cache loss. Require completion or explicit discard before switching forms. Reject wrong steps, stale versions and foreign file references. Retain accepted answers after a validation error. Discard cannot cancel a quoted Order.

| Offering | Required answers | Optional answers |
| --- | --- | --- |
| Thesis proposal writing | University, Degree, Major, title, study type, student and supervisors | Advisors |
| Research project proposal writing | University, title, study type and main researcher | Other researchers |
| Proposal editing | Existing proposal and comments | — |
| Thesis writing | University, Degree, Major, proposal and evidence branch below | — |
| Thesis editing | Existing thesis and comments | — |
| Paper writing | Either thesis or research project source file | — |

Use the [original Persian prompts and ten study types](../../idea.md), including the unknown choice. Accept every free-text Major for each of the five listed Degrees. Comments accept text, file or both. Both proposal forms, both editing forms and paper writing allow optional text-only instructions up to 500 words and optional [Discount Code redemption](spec-05.md).

For thesis writing, request findings first. If absent, ask about data. A positive answer requires the corresponding file. If both are absent, display the Synthetic Data terms and require explicit consent. Save exact wording, version, Customer, Order and time for Manager review. Refusal or silence stops pricing.

## Files that change

Orders draft, answer and consent records, Persian question flows, upload references and intake scenarios.

## Risks

Losing the current step can attach an answer to the wrong Order. A missing upload cannot stand in for consent.

## Proof

- Complete all six forms through the bot interface, exercising both paper sources, each comments mode, all Degree choices and an unfamiliar Major. Verify a Price Offer only after required answers.
- Try 500 and 501 words and an attachment as extra instructions. Only the first succeeds. Restart mid-form, clear Valkey, resume and test switching and discard.
- Exercise findings, data only and neither. Verify missing required files block progress. In the last branch verify refusal blocks pricing and affirmative consent remains readable after terms change.

## Out of Scope

Automated research, writing, generation of Synthetic Data and MCP integration.

## Further Notes

Use [private document handling](spec-09.md) for uploads and [review rules](spec-08.md) for later title edits.
