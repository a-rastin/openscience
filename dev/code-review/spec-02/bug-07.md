# Bug-07: Poller memory grows indefinitely

poller.py — lines 31–46

Completed update IDs remain in _states for the process lifetime.

Every invocation of next_offset() scans the entire dictionary.
Updates processed	Entries retained
10,000	10,000
100,000	100,000
1,000,000	1,000,000
This creates increasing memory consumption and polling overhead.

Remove completed entries below the acknowledged offset while retaining a high-water mark and unfinished updates.
