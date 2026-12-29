# Spec-01: Persian bot access and Order history

## Order of work

1. Authenticate the bot and resolve the Customer from each Telegram update.
2. Check public channel membership and ownership before serving a view or action.
3. Connect Persian navigation, help and Order history to the owning modules.

## Implementation Decisions

Use one aiogram 3 long poller and a private Django REST Framework (DRF) interface. Authenticate the bot separately from Telegram. Only the backend and workers access PostgreSQL and private files. Use the sender’s numeric ID as the unique Customer identity. Ignore identity claims in forms. Require private chat for Orders and payments.

Check public channel membership on every interaction, including old buttons. Accept owners, administrators, members and restricted participants who remain members. Otherwise show the join link and a fresh check. On uncertainty withhold access and offer retry. Keep /paysupport available without revealing protected details. Incoming payment evidence and refunds continue independently.

Provide /start, /purchase, /subscriptions, /wallet, /price, /terms and /support plus personal invitations and statistics. Use right-to-left Persian, word labels and [glossary terms](../glossary.md). Show configured Telegram and email contacts. Scope history cursors, opaque callbacks, files and actions to the owner. Show each Order’s current state, installment status, applicable deadlines and permitted next actions. Store UTC instants and display Tehran local Solar Hijri dates.

## Files that change

Access and history queries, Customer migration, bot menus and private DRF adapters, Persian messages and access scenarios.

## Risks

A forwarded button or the name of the researcher on an Order could be mistaken for proof of ownership.

## Proof

- Through authenticated DRF requests, attempt another Customer’s history cursor and Order reference. Neither reveals a record. A matching researcher name grants nothing.
- Exercise every membership category, a timeout, departure after payment and rejoining. Verify protected views disappear immediately and return after a successful check.
- Exercise the bot adapter in Persian. Check private and group chat behavior, support contacts, payment help and a UTC date that rolls into tomorrow in Tehran.

## Out of Scope

Support conversations inside the bot and Customer access to the private document channel.

## Further Notes

Apply the [shared request rules](spec-02.md) to every action. [Manager access](spec-11.md) uses separate identities.
