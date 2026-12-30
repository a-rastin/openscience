# Bug-02: Every invitation attempt loads the entire invitation graph

Location: referrals/services.py, lines 85–103

```python
children = {}
for parent, child in Invitation.objects.values_list(
    "inviter_id", "invited_id"
):
    children.setdefault(parent, []).append(child)
```

Every eligible invitation attempt loads all invitation relationships from PostgreSQL and reconstructs the graph in Python.

This also happens when an already-attributed Customer opens another valid invitation link before their first Deposit.

Metric	Current implementation
Database rows retrieved	O(E)
Python memory consumption	O(E)
Worst-case traversal	O(V + E)
Customer locks held during traversal	Yes

As the platform grows, invitation processing will become increasingly expensive and extend database lock duration.

## Recommended fix

The existing database model guarantees that each invited Customer has at most one inviter through a OneToOneField.

Take advantage of this property.
1. Return the existing attribution immediately when one exists.
2. Traverse the proposed inviter's ancestors.
3. Reject the invitation if the invited Customer appears among those ancestors.
4. Use a PostgreSQL recursive CTE to perform the traversal in one query, with protection against existing cycles.
This limits traversal to the relevant ancestry chain.
