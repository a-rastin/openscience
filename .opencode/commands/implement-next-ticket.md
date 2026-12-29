---
name: implement-next-ticket
---

Find the frontier ticket (either user mentions it in the prompt or you can find it in the [`tickets/`](/dev/tickets/) folder; it is the first not-implemented ticket).

Read these documents:
- [`AGENTS.md`](AGENTS.md)
- The frontier ticket from [`tickets/`](/dev/tickets/) folder.
- The spec that this ticket belongs to, from [`specs/`](/dev/specs/) folder.
- [`index.md`](/dev/why/index.md)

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










This session is the orchestrator of subagents.

Follow these steps one after another:

1. Run a subagent with this prompt: "Find and read the frontier ticket, read necessary documents in [`/dev`](/dev) folder. Use [`/.opencode/skills/tdd/SKILL.md`](/.opencode/skills/tdd/SKILL.md) & [`/.opencode/skills/ponytail/SKILL.md`](/.opencode/skills/ponytail/SKILL.md) skills and generate one (only one) tdd red test for the ticket in [`/tests/tdd](/test/tdd) as `sp-XX-ti-XX-te-XX`. Then run the test and make sure it fails (only the certain red test, do not run every other tests again and again). Then use [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill and commit that tdd test."

2. Run a subagent to use [`/.opencode/skills/tdd/SKILL.md`](/.opencode/skills/tdd/SKILL.md) & [`/.opencode/skills/ponytail/SKILL.md`](/.opencode/skills/ponytail/SKILL.md) skills and write only enough code to pass the red test (only the certain red test, do not run every other tests again and again), (in this step you don't need to confirm the failure first.). Then uses [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill and commit changes.

Steps 1 and 2 are a loop, after step 2, go back to step one and generate the second red test and go on. Only go to step 3 if you made sure no more tests are needed for the ticket to implement (this loop should not take more that 10 turns to fully implement the ticket.).

3. Run a subagent with this prompt:
{Use [`/.opencode/skills/keep-the-why/SKILL.md`](/.opencode/skills/keep-the-why/SKILL.md) skill and only analyse changes since the last `docs(why)` commit. Then use [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill and commit keep-the-why changes (if present), (do not run any kind of test in this step).}

4. Run a subagent to use [`/.opencode/skills/documentation/SKILL.md`](/.opencode/skills/documentation/SKILL.md) skill and write a progress note for this ticket in [`dev/progress-tracker`](dev/progress-tracker) as `spec-XX-ticket-XX.md`. Then creates/updates the [`dev/changelog.md`](dev/changelog.md). Then uses [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill to commit changes to the git. Subagent should not run any test in this step.



