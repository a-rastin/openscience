# Spec-03: Catalog, Price Offers and fixed Quotes

## Order of work

1. Seed independent rates and expose current prices in Persian.
2. Let a Manager edit rates and durations with version checks and audited history.
3. Present both options for complete intake and fix the selected terms atomically.

## Implementation Decisions

Seed once using the [initial rates and Degree table in §6](../system-design.md). Maintain one rate per Degree for thesis proposal writing and thesis writing, plus one each for research project proposals, both editing offerings and papers. Store whole Stars and positive durations. Rush adds its surcharge and shortens turnaround.

Read consistent terms for both options. Retain the Price Offer reference and Order. Under the same lock used for selection, compare both totals and both durations with current terms. Any difference replaces both options and requires fresh selection, even if only the unselected option changed.

A current selection ends intake and creates one immutable Quote with option, duration and total. Create separate Deposit and Final Payment obligations in the same transaction. Round half up for the Deposit and assign the remainder to Final Payment. Preserve these records across catalog and Wallet changes.

## Files that change

Catalog and Quotes modules and migrations, Manager rate editor, Persian prices and selection views, selection scenarios.

## Risks

Reading prices and creating obligations in separate transactions can commit terms the Customer never saw.

## Proof

- Verify all 14 rates against the design. Change PhD thesis pricing and redeploy. The professional doctorate remains 2,800 Stars and the edit survives.
- Change each of the four displayed values independently before selection. Each stale button returns a replacement pair with no Quote.
- Select Rush for a master’s thesis proposal and then reprice before payment. Observe 850 Stars, three days and two obligations of 425. An 801-Star selection yields 401 and 400.
- Race both buttons and a Manager edit. Observe at most one Quote with a consistent pair of obligations.

## Out of Scope

Collecting installments and starting the delivery clock.

## Further Notes

[Orders](spec-04.md) determines intake completeness. [Payments](spec-06.md) consumes the fixed obligations.
