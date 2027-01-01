# Wallet

## Manager credits compensate outstanding debits on original grants

**Id:** 69f8c11a-b428-4536-a322-9da310c3a9c3
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-11 ticket-06 acceptance criteria; commit b98a66e
**Revisit when:** Manager credits become scoped to an offering, or Wallet credit can no longer be attributed to existing grants

A positive Manager Wallet adjustment locks the Customer's grants and posts positive ledger entries to the oldest grants with outstanding debits, computed as each grant's amount minus its unallocated ledger total, until the credit is consumed; only any remainder opens a new unrestricted grant sourced from the adjustment correlation key. Debits still spend only unallocated credit in the same oldest-first order and reject amounts above available credit, and the Customer and grant locks serialize credit corrections with competing adjustments, reservations and debits.

**Reason:** ticket-06 requires correcting a debit with a compensating entry while retaining the original ledger entry and grant references. Posting the correction back to the debited grants keeps the ledger and grant offering scope traceable instead of leaving a depleted grant beside a separate new grant, and the shared locks keep the resulting balance and available-credit checks consistent under races.

**Rejected alternative:** always create a new `manager-adjustment:<correlation_key>` grant for a credit and its ledger entry, as the earlier adjustment implementation did. That left the original debit on its original grant and placed the correction on a different grant, losing the grant reference the compensating entry must retain and splitting one grant's balance across two records.
