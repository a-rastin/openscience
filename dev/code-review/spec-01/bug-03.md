P0-03 — Pagination exceeds Telegram's callback limit
access/views.py — lines 49–58
access/views.py — lines 96–105

Telegram limits callback_data to 64 bytes according to its official Bot API documentation.

The implementation embeds a Django-signed JSON cursor containing:
- Customer ID
- Order creation timestamp
- Order ID
- Timestamp signature
- Cryptographic signature
The callback also includes the view:order_history: prefix.

My isolated calculation produced 114 bytes before adding the Django signature for a representative cursor.

Impact: Customers with more than ten Orders may fail to receive the entire history message because Telegram rejects the inline keyboard.

Required fix: Use a short, opaque, server-side cursor mapped to the Customer and pagination position.

Add this assertion for every generated callback:
assert 1 <= len(callback_data.encode("utf-8")) <= 64
