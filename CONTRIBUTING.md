# Contributing

Thanks for looking at the project!

## Setup

```powershell
git clone https://github.com/zxxtradingguider-cmd/coinglass-telegram-bot.git
cd coinglass-telegram-bot
Copy-Item .env.example .env   # optional: only needed to run against the real APIs
```

No dependencies to install - plain Node.js 18+.

## Before you open a PR

```powershell
node test-e2e.mjs   # must print ALL TESTS PASSED
```

The test suite fakes both the CoinGlass and the Telegram APIs, so it runs offline and never needs real keys.

## Guidelines

- Keep it zero-dependency.
- One behavior per pull request, with a test that covers it in `test-e2e.mjs`.
- Match the existing style: small functions, clear names, no semicolon drama.
