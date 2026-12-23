# CoinGlass → Telegram signal bot

[![CI](https://github.com/zxxtradingguider-cmd/coinglass-telegram-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/zxxtradingguider-cmd/coinglass-telegram-bot/actions/workflows/ci.yml)

Watches futures market data on CoinGlass and pushes signal alerts to a Telegram chat.

Zero dependencies — plain Node.js (18+), no npm install needed.

## Signals

Every poll pulls four series from CoinGlass and checks them against thresholds:

| Signal | Data source | Default trigger |
| --- | --- | --- |
| Funding extreme | OI-weighted funding rate | ≥ +0.03% (longs crowded) or ≤ −0.01% (shorts crowded) |
| Liquidation spike | Aggregated long/short liquidations | ≥ $100M in the latest candle |
| Open interest move | Aggregated OI | ±3% between the last two candles |
| Price move | Pair price candles | ±2% between the last two candles |

Each signal is rate-limited by a cooldown (default 240 min) so the same alert doesn't spam you.

### Sample alert

```
🎯 BTC · LONG idea (valid 60 min)
Entry ~46,150 · invalidation 45,720 · targets 46,550 / 47,050
Why: footprint signal "Trapped shorts"; spot delta green; funding neutral
Expires 02:56 UTC · via CoinGlass · not financial advice
```

## Setup

1. **CoinGlass API key** — create one at <https://www.coinglass.com/pricing> (the Hobbyist plan is enough; minimum candle interval is `4h`).
2. **Telegram bot**:
   - Talk to [@BotFather](https://t.me/BotFather), send `/newbot`, pick a name, and copy the token.
   - Send any message to your new bot (bots can't message you first).
   - Get your chat id: open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` and read `result[].message.chat.id`.
3. **Configure**: copy `.env.example` to `.env` and fill in the three credentials.

```powershell
Copy-Item .env.example .env
notepad .env
```

## Usage

```powershell
# verify Telegram delivery
node bot.mjs --test-telegram

# see what CoinGlass returns right now (raw latest values)
node bot.mjs --check-data

# one poll: fetch, evaluate, send what crossed a threshold
node bot.mjs --once

# keep watching (POLL_SECONDS between polls, Ctrl+C to stop)
node bot.mjs --watch
```

No keys yet? Try it with built-in sample data:

```powershell
node bot.mjs --mock --dry-run --once
```

Flags: `--dry-run` prints messages instead of sending them, `--mock` uses sample data.

## No CoinGlass API key? Browser-driven mode

Instead of the REST API, the bot logic can also run as an OpenCode **automation** that reads the CoinGlass page from your own browser tab and pushes signals to Telegram. It needs no CoinGlass key, only the Telegram ones above.

- A dedicated tab with the id `coinglass-live` is kept open at the CoinGlass chart URL (`keepOpen`, so idle cleanup never closes it).
- The automation `CoinGlass → Telegram signals` runs every 5 minutes, extracts price, 24h change, funding, aggregate open interest and top movers from the page, and sends to Telegram when:
  - price moved ≥ 0.4% since the previous check,
  - aggregate open interest moved ≥ 1%,
  - funding flipped sign,
  - the 24h change moved ≥ 0.75 percentage points,
  - or once an hour as a heartbeat "BTC pulse" with the current numbers and the top mover.
- It keeps its own state (last values, cooldowns, counters) between runs, and warns on Telegram if it loses access to the tab for more than 6 hours.

Caveat: automations run while OpenCode is running, and the tab must stay open in the browser (if the browser restarts, reopen the CoinGlass tab and the automation picks it up again).

## Run it on a schedule

`--watch` is enough while a terminal is open. To survive reboots on Windows, add a Task Scheduler job:

1. Open Task Scheduler → Create Task.
2. Trigger: *At startup* (or every 5 minutes).
3. Action: *Start a program* → `node`, arguments `bot.mjs --watch`, start in `C:\Users\Admin\coinglass-telegram-bot`.

## Tuning

All thresholds live in `.env` (see `.env.example`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `COINGLASS_API_KEY` | — | CoinGlass v4 API key (not needed in `--mock` mode) |
| `TELEGRAM_BOT_TOKEN` | — | Bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | — | Chat that receives the alerts |
| `SYMBOL` | `BTC` | Coin symbol used by CoinGlass |
| `PAIR` | `BTCUSDT` | Futures pair for price candles |
| `EXCHANGE` | `Binance` | Exchange for price candles |
| `EXCHANGES` | `Binance,OKX,Bybit` | Exchanges summed for liquidations |
| `INTERVAL` | `4h` | Candle interval (Hobbyist plan minimum is `4h`) |
| `POLL_SECONDS` | `300` | Seconds between polls in `--watch` |
| `COOLDOWN_MINUTES` | `240` | Minimum gap between repeats of one signal |
| `FUNDING_HIGH_PCT` | `0.03` | Funding % that flags crowded longs |
| `FUNDING_LOW_PCT` | `-0.01` | Funding % that flags crowded shorts |
| `LIQUIDATION_USD` | `100000000` | Liquidation total that counts as a spike |
| `OI_CHANGE_PCT` | `3` | Open-interest move (%) worth alerting |
| `PRICE_MOVE_PCT` | `2` | Price move (%) worth alerting |

Advanced: `COINGLASS_API_BASE`, `TELEGRAM_API_BASE` (for tests/proxies) and `STATE_FILE` (where cooldowns are stored).

## Architecture

```
poll loop (--watch)
   └─ fetch 4 CoinGlass series in parallel (price, OI, funding, liquidations)
        └─ analyze() -> signals above thresholds
             └─ cooldown check (.state.json)
                  └─ Telegram sendMessage
```

Failures of one endpoint don't stop the others (`Promise.allSettled`), HTTP 429/5xx are retried with backoff, and the cooldown state prevents duplicate alerts.

## Troubleshooting

- **`code 401/403` from CoinGlass** – the endpoint isn't included in your plan, or the key is wrong.
- **`code 429`** – rate limited; the bot retries automatically with backoff.
- **Interval error** – on the Hobbyist plan use `INTERVAL=4h` or longer.
- **Telegram `400 chat not found`** – send a message to your bot first, then double-check the chat id.
- **No signals at all** – lower the thresholds, or try `node bot.mjs --mock --dry-run --once` to confirm the pipeline.

## Test

```powershell
node test-e2e.mjs
```

Spins up fake CoinGlass and Telegram servers and verifies the full pipeline (signal detection, message content, cooldown, error handling) without any real keys or network.

## Files

| File | Purpose |
| --- | --- |
| `bot.mjs` | The bot |
| `test-e2e.mjs` | End-to-end test with local fake APIs |
| `.env.example` | Config template |
| `.state.json` | Cooldown state, created at runtime |

> Signals are informational market alerts, not financial advice.

## License

MIT © 2026 zxxtradingguider-cmd
