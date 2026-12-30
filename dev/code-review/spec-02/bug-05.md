# Bug-05: Permanent Telegram errors can stall polling

poller.py — lines 84–124

Every processing exception causes another retry.
except Exception:

```python
    self._schedule_retry(update_id)
    return
```

The default retry delay is only 50 milliseconds.

Permanent failures include:
- Expired callback queries.
- Customers who have blocked the bot.
- Invalid Telegram message formatting.
- Inaccessible chats.
Because next_offset() retains the smallest unfinished update, a permanently failing update can prevent offset advancement. Once the Telegram polling batch fills, newer updates can become inaccessible.

Additionally, an exception from get_updates() itself escapes run_forever() and can terminate the polling process.

## Recommended fix

- Distinguish permanent and transient Telegram errors.
- Separate durable business completion from customer-response delivery.
- Implement bounded exponential backoff.
- Handle polling transport failures.
- Record permanently failed deliveries for operational review.
