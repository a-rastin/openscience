---
name: implement-next-ticket
---

Find the frontier ticket (either user mentions it in the prompt or you can find it in the [`tickets/`](/dev/tickets/) folder; it is the first not-implemented ticket).

Read these documents:
- [`AGENTS.md`](AGENTS.md)
- The frontier ticket from [`tickets/`](/dev/tickets/) folder.
- The spec that this ticket belongs to, from [`specs/`](/dev/specs/) folder.
- [`index.md`](/dev/why/index.md)
- The newest document in [`progress-tracker/`](/dev/progress-tracker/) folder.

Use these skills:
- [`ponytail`](/.opencode/skills/ponytail/SKILL.md)
- [`tdd`](/.opencode/skills/tdd/SKILL.md)
- [`commit`](/.opencode/skills/commit/SKILL.md)

Run this loop:
1. Write the first `red` test and record it in the [`tdd/](/tests/tdd/) folder as `specNN-ticketNN-test01`.
2. Commit the first `red` test.
3. Write code to make it `green`.
4. Commit the `green` test.
5. Write the second `red` test and goes on until the ticket implements perfectly.

After the implementation of the ticket, run a subagent with a fresh context window with this prompt:

```
Read this file:
- [`changelog.md`](/templates/changelog.md)

Use these skills:
- [`keep-the-why`](/.opencode/skills/keep-the-why/SKILL.md)
- [`commit`](/.opencode/skills/commit/SKILL.md)
- [`documentation`](/.opencode/skills/documentation/SKILL.md)

Update (or create if don't exist):
- keep-the-why (only if necessary)
- [`changelog.md`](changelog.md)
- [`progress-tracker/`](dev/progress-tracker) as `spec-XX-ticket-XX.md

Then commit changes to git.
```


