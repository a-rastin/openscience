# Bug-01:Manual retry can duplicate a successfully sent notification

Outbox notifications, lines 35–55 · Lines 104–114

The following sequence can produce duplicate Telegram messages.

1. A notification fails temporarily.
2. An automatic retry succeeds.
3. The worker persists the successful outcome.
4. The worker crashes before marking the work completed.
5. Its lease expires.
6. A Manager manually retries the notification.
7. The retry clears the successful outcome and makes the work eligible for another send.

The automatic worker already handles interrupted completion correctly. The new manual recovery path defeats that protection.

I reproduced this behavior using the extracted PR functions with simulated persistence.

## Required fix:

Reject manual retries whenever a successful outcome has already been recorded. Preserve that evidence and allow normal completion recovery.
