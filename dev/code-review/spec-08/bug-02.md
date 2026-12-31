# Bug-02: Incomplete Telegram history can trigger an incorrect refund retry

Files
- outbox/refunds.py — lines 112–150
- outbox/worker.py — lines 639–699
- outbox/telegram.py — transaction retrieval

The reconciliation worker retrieves a single page of Telegram transactions.

```python
transactions = getter()
```

The adapter defaults to 100 transactions. The classifier treats the presence of the original positive payment without a corresponding negative transaction as confirmation that the refund was unsuccessful.

```python
if originals and all(
    transaction["amount"] == amount for transaction in matched
):
    return "not_applied", originals[-1]
```

A partial transaction history cannot establish that conclusion.

I reproduced the classification problem by executing the PR's classifier locally with synthetic transaction data.
Evidence supplied	Classification
First 100 transactions containing the original payment	not_applied
All 101 transactions, including the refund	applied
The first classification permits another refund request.

The actual monetary consequence depends on Telegram's duplicate-refund protections, but the application's verification logic is incorrect independently of those protections.

## Recommended fix

- Implement transaction pagination.
- Require sufficient transaction-history coverage before concluding that a refund was unsuccessful.
- Account for delayed transaction visibility.
- Preserve uncertain whenever evidence is incomplete.
Reference: Telegram Bot API — getStarTransactions.
