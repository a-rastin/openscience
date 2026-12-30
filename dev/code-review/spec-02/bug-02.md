# Bug-02: Customer update ordering is not guaranteed

- poller.py — lines 57–81
- inbox.py — lines 102–119

The poller sorts updates and then launches independent asynchronous tasks.

```python
task = asyncio.create_task(self._process(update))
```

Sorting task creation does not guarantee HTTP arrival order.

For example, updates 101 and 103 belong to the same customer. If request 101 experiences network latency, request 103 can reach PostgreSQL first.

The backend's _has_earlier_pending() check cannot detect an earlier update that has yet to be persisted.

## Isolated simulation result:

```python
Received order:       [101, 103]
Backend arrival order: [103, 101]
```

The PostgreSQL advisory lock cannot resolve this race because the earlier request might not exist when processing begins.

## Recommended fix

- Serialize update submission per customer.
- Preserve concurrency between different customers.
- Keep pre-checkout processing independent.
- Alternatively, persist an entire received batch before processing individual updates.
