---
name: tdd
description: Test-driven development. Use when the user wants to build features or fix bugs test-first.
---

# Test-Driven Development (TDD)

## Overview

TDD is the red → green loop. Write the test first. Watch it fail. Write minimal code to pass.

## Red-Green Loop

```dot
digraph tdd_cycle {
    rankdir=LR;
    red [label="RED\nWrite failing test", shape=box, style=filled, fillcolor="#ffcccc"];
    verify_red [label="Verify fails\ncorrectly", shape=diamond];
    green [label="GREEN\nMinimal code", shape=box, style=filled, fillcolor="#ccffcc"];
    verify_green [label="Verify passes\nAll green", shape=diamond];
    refactor [label="REFACTOR\nClean up", shape=box, style=filled, fillcolor="#ccccff"];
    next [label="Next", shape=ellipse];

    red -> verify_red;
    verify_red -> green [label="yes"];
    verify_red -> red [label="wrong\nfailure"];
    green -> verify_green;
    verify_green -> refactor [label="yes"];
    verify_green -> green [label="no"];
    refactor -> verify_green [label="stay\ngreen"];
    verify_green -> next;
    next -> red;
}
```
### RED - Write Failing Test

Write one minimal test showing what should happen.

<Good>
    ```typescript
    test('retries failed operations 3 times', async () => {
    let attempts = 0;
    const operation = () => {
    attempts++;
    if (attempts < 3) throw new Error('fail');
    return 'success';
    };

  const result = await retryOperation(operation);

  expect(result).toBe('success');
  expect(attempts).toBe(3);
});
```
Clear title, tests real behavior, one thing
</Good>

<Bad>
```typescript
test('retry works', async () => {
  const mock = jest.fn()
    .mockRejectedValueOnce(new Error())
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce('success');
  await retryOperation(mock);
  expect(mock).toHaveBeenCalledTimes(3);
});
```
Vague name, tests mock not code
</Bad>

**Requirements:**
- One behavior
- Clear title

### Verify RED - Watch It Fail

MANDATORY. Never skip.

Confirm:
- Fails because feature missing

### GREEN - Minimal Code

Write simplest code to pass the test.

<Good>
    ```typescript
    async function retryOperation<T>(fn: () => Promise<T>): Promise<T> {
        for (let i = 0; i < 3; i++) {
        try {
        return await fn();
        } catch (e) {
        if (i === 2) throw e;
        }
        }
        throw new Error('unreachable');
        }
        ```
        Just enough to pass
    </Good>

<Bad>
    ```typescript
    async function retryOperation<T>(
        fn: () => Promise<T>,
            options?: {
            maxRetries?: number;
            backoff?: 'linear' | 'exponential';
            onRetry?: (attempt: number) => void;
            }
            ): Promise<T> {
                // YAGNI
                }
                ```
                Over-engineered
            </Bad>

Don't add features, refactor other code, or "improve" beyond the test.

### Verify GREEN - Watch It Pass

MANDATORY.

Confirm:
- Test passes
- Output pristine (no errors, warnings)

**Test fails?** Fix code, not test.

**Other tests fail?** Fix now.

## What a good test is

Tests verify behavior through public interfaces, not implementation details. Code can change entirely; tests shouldn't. A good test reads like a specification: "user can checkout with valid cart" tells you exactly what capability exists, and it survives refactors because it doesn't care about internal structure.

## Naming the tests

Tests should be named after the exact ticket they belong to, using this pattern `specNN-ticketNN-testNN` (e.g. if you wrote two tests to implement `sp03-ti02`, the name of the tests will be `spec03-ticket02-test01.ts` and `spec03-ticket02-test02.ts`).

Tests also should have a `title`. Title should be short, clear and shows the test's real behaviour.


## Rules of the loop

- Don't anticipate future tests or add speculative features.
- Refactoring is not part of the loop. It belongs to the review stage, not the red → green implementation cycle.

## Verification Checklist

Before marking work complete:

- [ ] Every new function/method has a test
- [ ] Watched each test fail before implementing
- [ ] Each test failed for expected reason (feature missing, not typo)
- [ ] Wrote minimal code to pass each test
- [ ] All tests pass
- [ ] Output pristine (no errors, warnings)
- [ ] Tests use real code (mocks only if unavoidable)
- [ ] Edge cases and errors covered

Can't check all boxes? You skipped TDD. Start over.

## Index

Keep a `index.md` in the `/tests/tdd/` folder, and update it whenever write a new test. Keep name and title of each test there.

## Path to tests

Keep all of the tests in the `/tests/tdd/` folder.
