# Bug-01: Incoming payment evidence is discarded

bot/handlers.py — lines 98–113
access/views.py — lines 166–170

The bot handles every private message using:

```
acknowledgement = await backend.acknowledge(
    sender.id, "message", message.text or ""
)
```

Telegram successful payment messages contain structured successful_payment data. The implementation ignores that data.

I reproduced this behavior with an isolated test. A successful payment message was forwarded as:

```
backend.acknowledge(7, "message", "")
```

Additionally, the backend bypasses membership checks for explicitly submitted payment and refund events but simply returns a generic acknowledgement without recording or routing them.

Impact: A customer could pay successfully while the system loses the payment evidence.

## Required fix

- Handle Telegram payment updates explicitly.
- Preserve the complete payment evidence.
- Route evidence independently of membership.
- Durably record received events before acknowledging successful processing.
- Test that the evidence actually reaches its destination.
The financial settlement implementation can remain within Spec-06.
