# Bug-01: Wallet redemption can corrupt an active intake

access/views.py — lines 474–477
access/views.py — lines 711–755

The bot allows a Customer to initiate Wallet redemption while an intake is active.

However, the subsequent message is routed through the following condition.

```python
and not (has_active_intake or has_intake_replay)
and has_wallet_redemption_prompt(customer)
```

Consequently, the active intake takes precedence over the Wallet prompt.

Reproduction
1. Start a research proposal Order.
2. Reach the proposal title question.
3. Open `/wallet`.
4. Select «اعمال کد تخفیف».
5. Enter `SAVE80`.
The code can be saved as the proposal title instead of being redeemed.

I reproduced the incorrect routing using the PR's actual dispatch function with mocked dependencies.

## Required fix

Establish explicit conversation state. Either prevent Wallet redemption during an active intake or temporarily suspend intake while the Wallet prompt is active.

Add a regression test verifying that redemption cannot modify existing intake answers.
