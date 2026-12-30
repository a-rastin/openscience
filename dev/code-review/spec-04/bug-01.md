# Bug-01: Discount Code submission can permanently block a customer

access/views.py#L378-L387 · wallet/redemption.py · access/inbox.py#L134-L161

The default Wallet adapter returns uncertain. The intake handler translates this into HTTP 503, leaving the Telegram update unfinished.

The inbox prevents subsequent updates from the same customer from being processed until earlier updates complete.

## Reproduction

1. Run the application without a configured Wallet adapter.
2. Complete a proposal form.
3. Enter any Discount Code.
4. Attempt to skip, discard, or return to the main menu.
The original update continues to fail, and subsequent updates remain pending.

## Recommended fix

Distinguish an unconfigured Wallet from a genuinely uncertain financial transaction. Return a recoverable, completed response when redemption is unavailable before an attempt. Persist genuinely uncertain redemption attempts separately and reconcile them without indefinitely blocking customer navigation.



