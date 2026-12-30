# Bug-01: Concurrent invitations can still create cycles

Location: referrals/services.py, lines 106–126

The implementation locks the inviter and invited Customer in deterministic order.

```python
participant_ids = sorted({link.customer_id, invited_customer.pk})
locked = {
    customer.pk: customer
    for customer in Customer.objects.select_for_update()
    .filter(pk__in=participant_ids)
    .order_by("pk")
}
```

This protects reciprocal invitations and some transitive invitation races. However, two concurrent transactions involving completely different Customer rows can still collectively create a cycle.

## Reproduction scenario

Assume two existing invitations, A → B and C → D.

Transaction	Proposed invitation	Locked Customers	Cycle detected
T1	B → C	B, C	No
T2	D → A	D, A	No

Both transactions can pass validation before either commits. Their locks do not conflict.

The resulting graph is:
ABCDT1T2




This violates the explicit prohibition against invitation cycles and permits circular referral relationships that can generate Wallet rewards.

I independently exercised the PR's actual cycle-detection function against this scenario. Both concurrent checks accepted the proposed invitation, while sequential execution correctly rejected the second.

## Recommended fix

Use a PostgreSQL transaction-scoped advisory lock dedicated to invitation graph mutations.
from django.db import connection, transaction

```python
@transaction.atomic
def attribute_invitation(token, invited_customer):
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT pg_advisory_xact_lock(%s, %s)",
            [7, 1],
        )
```

    # Retain Customer locking, eligibility checks,
    # cycle validation and invitation creation.

Reserve and document the advisory lock namespace, and ensure every invitation graph mutation follows the same locking protocol.

Add a four-Customer concurrency regression test that forces both requests to overlap and verifies exactly one new invitation persists.
