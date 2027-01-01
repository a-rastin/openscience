# Bug-02: Editing a scheduled notification leaves obsolete messages queued

Notification scheduling, lines 399–417 · Worker eligibility, lines 211–218

Every policy update creates new work using the policy version. Previously scheduled work remains eligible because the worker only checks whether optional notifications are enabled.

For example, a Manager schedules a message for Customer A, subsequently corrects the message and replaces Customer A with Customer B before delivery. Both scheduled versions can still execute.

This can deliver outdated content or send messages to removed recipients.

## Required fix:

Define supersession behavior for pending policy notifications. Check the current policy version before sending or transactionally cancel superseded pending work while preserving historical outcomes.
