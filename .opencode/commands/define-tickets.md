---
name: define-tickets
---

Find the  frontier (the first spec without tickets) spec from [`specs/`](/dev/specs/).

Create a new git branch, name it after the spec (`spec-NN`) and move on that branch.

Read these files:
- [`intent.md`](/dev/intent.md)
- [`system-design.md`](/dev/system-design.md)
- [`glossary.md`](dev/glossary.md)
- [`ADR/`](dev/ADR/)

Use these skills:
- [`to-ticket`](/.opencode/skills/to-ticket/SKILL.md)
- [`documentation`](/.opencode/skills/documentation/SKILL.md).

Generate a suggestive list of tickets (with title and a short description) and ask the user to confirm.

After confirmation, write tickets for that specification and record record them in [`tickets/spec-NN/`](/dev/tickets/spec-NN/) as `ticket-NN.md`.

Then commit changes to git using [`commit`](/.opencode/skills/commit/SKILL.md) skill.
