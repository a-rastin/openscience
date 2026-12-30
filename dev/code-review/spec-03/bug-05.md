# Bug-05: Integer overflow in Rush pricing

Files:
- catalog/models.py
- quotes/models.py

Both `base_price` and `rush_surcharge` use `PositiveIntegerField`.

Their sum is stored in another `PositiveIntegerField`.

Individually valid values can exceed PostgreSQL's signed integer maximum when combined.

Field	Value
Base price	2,147,483,647
Rush surcharge	150
Rush total	2,147,483,797
Maximum supported	2,147,483,647
The calculated price can be displayed successfully but fail when persisted.

## Recommended fix

Define a realistic maximum price based on the supported payment provider and validate the combined Rush total before saving a rate.
