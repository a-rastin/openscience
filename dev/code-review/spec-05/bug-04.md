# Bug-04: Discount Code deadline loses precision during editing

orders/services.py — lines 92–116
wallet/admin.py — lines 22–46

The parser accepts seconds, while the formatter displays only hours and minutes.

I executed the conversion functions and confirmed the following round-trip behavior.
Stage	Value
Original input	1405/08/10 12:34:56
Stored UTC	2026-11-01 09:04:56
Reopened dashboard	۱۴۰۵/۰۸/۱۰ ۱۲:۳۴
Resaved UTC	2026-11-01 09:04:00
An unrelated edit can silently shorten the redemption deadline by up to 59 seconds.

## Required fix

Preserve seconds when formatting editable deadlines or explicitly restrict input precision to minutes.
