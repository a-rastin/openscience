# Bug-03: Successful redemption retries lose their original result

wallet/redemptions.py — lines 165–171
access/views.py — lines 723–737

A successful redemption clears the Wallet prompt. Subsequent requests are routed to the redemption module only when that prompt exists.

Although `redeem_wallet_code()` implements retry handling, the dispatcher can prevent execution from reaching it.

I reproduced this behavior through the dispatch function.

Request	Expected	Actual
First redemption	Confirmation	Confirmation
Same retry key and code	Previous confirmation	Generic acknowledgement
Same retry key and different code	Conflict	Generic acknowledgement

This affects requests that reach dispatch without being resolved by the separate Telegram update deduplication mechanism.

## Required fix

Check for an existing `wallet_redeem` mutation before deciding whether an active prompt is required. The existing intake replay implementation provides a suitable pattern.
