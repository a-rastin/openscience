# Bug-04: Backend error responses crash the bot handler

bot/backend.py — lines 26–34
bot/handlers.py — lines 38–50

The HTTP adapter returns error dictionaries directly. The renderer then assumes that every response contains `message`.

```
message = result["message"]
```

Several backend errors contain only `reason` and `action`.

I reproduced the following failures:
Backend reason	Bot result
order_not_found	KeyError: 'message'
order_version_conflict	KeyError: 'message'
temporary_failure	KeyError: 'message'

## Impact

Customers encountering expired buttons, unavailable Orders or backend failures may receive no response.

## Required fix

Implement centralized error rendering with safe Persian messages and appropriate recovery buttons for every supported error response.
