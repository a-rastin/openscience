---
name: fix-the-bug
---

Find the frontier bug from the code-review report in the [`code-review/spec-NN/`](/dev/code-review/spec-NN/) folder.

Read these documents:
- [`AGENTS.md`](AGENTS.md)
- The spec that this bug belongs to, from [`specs/`](/dev/specs/) folder.
- The ticket that this bug belongs to, from [`tickets/spec-NN/`](/dev/tickets/spec-NN/) folder.
- [`index.md`](/dev/why/index.md)

Use these skills:
- [`ponytail`](/.opencode/skills/ponytail/SKILL.md)
- [`fix`](/.opencode/skills/fix/SKILL.md)
- [`commit`](/.opencode/skills/commit/SKILL.md)

Fix the bug.

After fixing the bug, run a subagent with a fresh context window with this prompt:

```
Read this file:
- [`changelog.md`](/templates/changelog.md)

Use these skills:
- [`commit`](/.opencode/skills/commit/SKILL.md)
- [`documentation`](/.opencode/skills/documentation/SKILL.md)

Update (or create if don't exist):
- [`changelog.md`](changelog.md)
- [`progress-tracker/`](dev/progress-tracker) as `spec-XX-bug-XX.md

Then commit changes to git.
```
