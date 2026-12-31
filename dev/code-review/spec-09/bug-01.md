# Bug-01: Telegram cannot display the file retrieval button

Location: orders/services.py, lines 231–247

```python
"action": f"file:{order.reference}:{archive.reference}",
```

The archive reference is generated using a SHA-256 hexadecimal digest, which is already 64 characters long.

Telegram limits inline keyboard callback_data to 64 bytes.

Component	Bytes
file:	5
Order reference	Variable
Separator	1
Archive reference	64
Minimum total	>70

The bot passes this value directly to Telegram in bot/handlers.py.

# Impact

Telegram can reject the entire order detail message with BUTTON_DATA_INVALID. Customers may be unable to retrieve purchased files through order history.

## Required fix

Use a shorter opaque identifier, resolve it server-side, and retain ownership authorization.

Add an integration test covering every generated Telegram keyboard.

```python
assert 1 <= len(callback_data.encode("utf-8")) <= 64
```
