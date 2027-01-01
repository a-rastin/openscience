# Bug-02: Worker crashes can cause duplicate paid deliveries

Location: orders/delivery.py, lines 253–355 and lines 373–448

The delivery attempt and the external Telegram request occur inside the same database transaction.

```python
with transaction.atomic():
    ...
    attempt, send, response, failure = _send_attempt(...)
```

Inside _send_attempt():

```python
attempt = DeliveryAttempt.objects.create(
    status="in_flight",
    ...
)

response = telegram.send_document_bytes(...)
```

## Failure scenario

1. The worker creates an uncommitted in_flight attempt.
2. Telegram successfully receives the ZIP.
3. The worker crashes before committing the transaction.
4. PostgreSQL rolls back the attempt.
5. The worker lease expires.
6. Another worker finds no previous delivery evidence and sends the ZIP again.

The existing uncertainty-handling mechanism cannot recover an attempt that was rolled back.

This directly conflicts with Ticket 06.

## Required fix

Implement durable delivery attempts.

- Commit the authorized in_flight attempt before contacting Telegram.
- Perform the external request outside the database transaction.
- Record confirmation or failure in a subsequent transaction.
- Treat abandoned attempts as uncertain.
- Preserve coordination with concurrent deletion and resend operations.

Add a process-termination test immediately after Telegram accepts the document.
