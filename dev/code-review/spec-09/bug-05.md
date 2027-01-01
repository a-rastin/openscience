# Bug-05: Retained original archives can become inaccessible after revisions

Location: orders/delivery.py, lines 186–222

```python
if order.version != target_version:
    raise DeliveryRejected("target_version_changed")

...

if document.version != target_version:
    raise DeliveryRejected("target_version_changed")
```

Customer redelivery passes the current order version as the target version.

Consider the following lifecycle.

Event	Order version	Archive version
Original archive registered	5	5
Original delivered	5	5
Revised archive registered	6	6
Original requested again	6	5
The original archive now fails validation despite remaining available, paid, previously delivered, and undeleted.

Additionally, order_detail() selects only the latest available archive.

## Required fix

Separate the authorization rules for initial delivery from historical redelivery. Allow customers to retrieve previously authorized, retained versions while continuing to enforce ownership, payment, membership, checksum, and deletion checks.
