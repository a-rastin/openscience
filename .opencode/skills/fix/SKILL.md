---
name: fix
description: Use when encountering any bug, before proposing fixes.
---

# Fix

## Overview

ALWAYS find root cause before attempting fixes. Symptom fixes are failure.

## The Four Phases

You MUST complete each phase before proceeding to the next.

### Phase 1: Root Cause Investigation

BEFORE attempting ANY fix:

1. **Read Error Messages Carefully**
   - Don't skip past errors or warnings
   - They often contain the exact solution
   - Read stack traces completely
   - Note line numbers, file paths, error codes

2. **Reproduce Consistently**
   - Can you trigger it reliably?
   - What are the exact steps?
   - Does it happen every time?
   - If not reproducible → gather more data, don't guess

3. **Check Recent Changes**
   - What changed that could cause this?
   - Git diff, recent commits
   - New dependencies, config changes
   - Environmental differences

### Phase 3: Hypothesis and Testing

**Scientific method:**

1. **Form Single Hypothesis**
   - State clearly: "I think X is the root cause because Y"
   - Write it down
   - Be specific, not vague

2. **Test Minimally**
   - Make the SMALLEST possible change to test hypothesis
   - Don't fix multiple things at once

3. **Verify Before Continuing**
   - Did it work? Yes → Phase 4
   - Didn't work? Form NEW hypothesis
   - DON'T add more fixes on top

### Phase 4: Implementation

Fix the root cause, not the symptom. Run this loop:
1. Write the first `red` test and record it in the [`tdd/](/tests/tdd/) folder as `specNN-ticketNN-test01`.
2. Commit the first `red` test.
3. Write code to make it `green`.
4. Commit the `green` test.
5. Write the second `red` test and goes on until the bug fixes perfectly.
