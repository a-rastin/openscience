# Bug-04: Long revision text can break Telegram order history

Reproduced: Yes, at message construction.

## Locations

- access/views.py — L182–183
- orders/services.py — L217–218
- bot/handlers.py — L475

The implementation inserts the entire customer-provided revision text into order details and order history.

Telegram's sendMessage supports a maximum of 4,096 characters after entity parsing.

My isolated reproduction produced the following result.

Input	Characters
Revision request	4,096
Generated order detail	4,240
Telegram maximum	4,096

Even shorter requests can exceed the limit when multiple orders appear on the same history page.

## Recommended fix

- Display a bounded preview in order history.
- Provide a separate action for viewing the complete revision.
- Split oversized messages safely at the Telegram adapter level.
- Preserve the complete request in the database.

Required regression test: Verify that maximum-length submissions and multiple long revisions produce valid Telegram messages.
