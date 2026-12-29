# Bug-02: Customers cannot open Orders from history

access/views.py — lines 92–107
bot/handlers.py — lines 85–93

The backend returns:

```
body = {
    "view": "order_history",
    "message": "\n\n".join(lines)
}
```

The bot generates Order buttons from:

```
for order in result.get("orders") or []
```

The backend never supplies `orders`.

Consequently, customers see their Order titles and references but cannot select an Order to view its details.

I reproduced this using the actual history response and rendering functions with isolated dependencies. The resulting keyboard was `None`.

Why the tests missed it: The bot test double supplies an `orders` field that the production backend does not provide.

## Required fix

Establish one response contract shared by the backend, bot and tests. Generate an owner-scoped button for every displayed Order.
