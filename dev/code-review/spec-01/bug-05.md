# Bug-05: Bot username is hardcoded

referrals/services.py — line 7

```
BOT_USERNAME = "openscience_bot"
```

Invitation links will point to the wrong bot whenever the deployed username differs.

Use validated configuration or resolve the bot username through Telegram.
