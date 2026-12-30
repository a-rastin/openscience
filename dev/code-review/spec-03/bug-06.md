# Bug-06: Poor usability of the Manager dashboard

File: catalog/models.py

Neither Degree nor `Offering` defines `__str__()`.

Since both appear directly in the rate management dashboard, Django can display labels such as `Offering object (1)` and `Degree object (3)`.

This increases the likelihood of a Manager editing the wrong rate.

## Recommended fix

Add the following to both models.

```python
def __str__(self):
    return self.title
```
