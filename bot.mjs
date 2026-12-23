#!/usr/bin/env node
/**
 * CoinGlass -> Telegram signal bot
 *
 * Pulls futures data from CoinGlass (price, aggregated open interest,
 * OI-weighted funding rate, liquidations), turns threshold crossings into
 * concise signal messages and pushes them to a Telegram chat via the Bot API.
 *
 * Zero dependencies. Node 18+ (uses the global fetch).
 *
 * Usage:
 *   node bot.mjs --once            one poll, send signals, exit
 *   node bot.mjs --watch           poll forever (POLL_SECONDS)
 *   node bot.mjs --test-telegram   send a test message to Telegram and exit
 *   node bot.mjs --check-data      print the latest raw CoinGlass values and exit
 *
 * Flags:
 *   --dry-run   print messages instead of sending them
 *   --mock      use built-in sample data (works without any API keys)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.join(ROOT, '.env');

// ---------------------------------------------------------------- .env file
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv(ENV_PATH);

// ---------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = (name, fallback) => process.env[name] ?? fallback;
const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};
const pctChange = (from, to) => ((to - from) / from) * 100;
const last = (arr) => arr[arr.length - 1];
const prev = (arr) => arr[arr.length - 2];
const pad = (n) => String(n).padStart(2, '0');

function utcStamp(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
function fmtUsd(n) {
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}
const fmtPct = (n, d = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
const fmtPrice = (n) =>
  n.toLocaleString('en-US', { maximumFractionDigits: 2 });

function log(msg) {
  console.log(`[${new Date().toISOString().slice(0, 19).replace('T', ' ')}] ${msg}`);
}

// ---------------------------------------------------------------- config
const flags = new Set(process.argv.slice(2));
const DRY_RUN = flags.has('--dry-run');
const MOCK = flags.has('--mock');

const cfg = {
  coinglassKey: env('COINGLASS_API_KEY', ''),
  telegramToken: env('TELEGRAM_BOT_TOKEN', ''),
  telegramChatId: env('TELEGRAM_CHAT_ID', ''),

  symbol: env('SYMBOL', 'BTC'), // coin symbol used by CoinGlass
  pair: env('PAIR', 'BTCUSDT'), // futures pair for price candles
  exchange: env('EXCHANGE', 'Binance'), // exchange for price candles
  exchanges: env('EXCHANGES', 'Binance,OKX,Bybit'), // for liquidation totals
  interval: env('INTERVAL', '4h'), // candle interval (Hobbyist plan: 4h+)

  pollSeconds: Number(env('POLL_SECONDS', '300')),
  cooldownMinutes: Number(env('COOLDOWN_MINUTES', '240')),

  thresholds: {
    // OI-weighted funding rate, in % (0.01 means 0.01%)
    fundingHigh: Number(env('FUNDING_HIGH_PCT', '0.03')),
    fundingLow: Number(env('FUNDING_LOW_PCT', '-0.01')),
    // liquidation spike, USD total over the latest candle
    liqUsd: Number(env('LIQUIDATION_USD', '100000000')),
    // open interest change, % between the last two candles
    oiChangePct: Number(env('OI_CHANGE_PCT', '3')),
    // price change, % between the last two candles
    priceMovePct: Number(env('PRICE_MOVE_PCT', '2')),
  },
};

const CG_BASE = env('COINGLASS_API_BASE', 'https://open-api-v4.coinglass.com');
const TG_BASE = env('TELEGRAM_API_BASE', 'https://api.telegram.org');
const STATE_PATH = env('STATE_FILE', path.join(ROOT, '.state.json'));

// ---------------------------------------------------------------- state
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { sent: {} };
  }
}
function saveState(state) {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (err) {
    log(`WARN: could not save state: ${err.message}`);
  }
}

// ---------------------------------------------------------------- CoinGlass
async function cgGet(pathname, params, attempt = 1) {
  const url = new URL(CG_BASE + pathname);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }

  const res = await fetch(url, {
    headers: { accept: 'application/json', 'CG-API-KEY': cfg.coinglassKey },
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => null);

  if ((res.status === 429 || res.status >= 500) && attempt <= 3) {
    log(`CoinGlass ${pathname}: HTTP ${res.status}, retrying (${attempt}/3)...`);
    await sleep(attempt * 2000);
    return cgGet(pathname, params, attempt + 1);
  }
  if (!res.ok || !body || String(body.code) !== '0') {
    const reason = body?.msg || body?.message || `HTTP ${res.status}`;
    throw new Error(`CoinGlass ${pathname} failed: ${reason} (code ${body?.code ?? '?'})`);
  }
  return body.data;
}

const fetchPrice = () =>
  cgGet('/api/futures/price/history', {
    exchange: cfg.exchange,
    symbol: cfg.pair,
    interval: cfg.interval,
    limit: 24,
  });
const fetchOi = () =>
  cgGet('/api/futures/open-interest/aggregated-history', {
    symbol: cfg.symbol,
    interval: cfg.interval,
    limit: 24,
  });
const fetchFunding = () =>
  cgGet('/api/futures/funding-rate/oi-weight-history', {
    symbol: cfg.symbol,
    interval: cfg.interval,
    limit: 24,
  });
const fetchLiq = () =>
  cgGet('/api/futures/liquidation/aggregated-history', {
    exchange_list: cfg.exchanges,
    symbol: cfg.symbol,
    interval: cfg.interval,
    limit: 24,
  });

// ---------------------------------------------------------------- mock data
const MOCK_TIME = Date.UTC(2026, 11, 21, 0, 0, 0); // fixed, so cooldown is testable
const MOCK_DATA = {
  price: [
    { time: MOCK_TIME - 4 * 3600e3, open: '45300', high: '45400', low: '44950', close: '45900', volume_usd: '520000000' },
    { time: MOCK_TIME, open: '45900', high: '46010', low: '44680', close: '44800', volume_usd: '610000000' },
  ],
  oi: [
    { time: MOCK_TIME - 4 * 3600e3, open: '51800000000', high: '52100000000', low: '51650000000', close: '52000000000' },
    { time: MOCK_TIME, open: '52000000000', high: '53800000000', low: '51950000000', close: '53620000000' },
  ],
  funding: [
    { time: MOCK_TIME - 4 * 3600e3, open: '0.012', high: '0.015', low: '0.011', close: '0.012' },
    { time: MOCK_TIME, open: '0.012', high: '0.043', low: '0.012', close: '0.041' },
  ],
  liq: [
    { time: MOCK_TIME - 4 * 3600e3, aggregated_long_liquidation_usd: 8100000, aggregated_short_liquidation_usd: 2200000 },
    { time: MOCK_TIME, aggregated_long_liquidation_usd: 120000000, aggregated_short_liquidation_usd: 2000000 },
  ],
};

// ---------------------------------------------------------------- signals
/**
 * Turn the fetched series into a list of signal messages.
 * Each signal: { key, text }. The key is used for the cooldown.
 */
function analyze({ price, oi, funding, liq }) {
  const signals = [];
  const t = cfg.thresholds;
  const coin = cfg.symbol;

  // ---- funding rate extremes
  if (funding?.length >= 1) {
    const c = last(funding);
    const v = toNum(c.close);
    if (Number.isFinite(v)) {
      if (v >= t.fundingHigh) {
        signals.push({
          key: 'funding-high',
          text: [
            `🚨 ${coin} · Funding extreme (longs crowded)`,
            `OI-weighted funding: ${fmtPct(v, 4)} (threshold ${fmtPct(t.fundingHigh, 4)})`,
            'Longs are paying heavily to stay long -> long leverage is crowded, downside squeeze risk.',
            `🕒 ${cfg.interval} candle · ${utcStamp(c.time)}`,
          ].join('\n'),
        });
      } else if (v <= t.fundingLow) {
        signals.push({
          key: 'funding-low',
          text: [
            `🚨 ${coin} · Funding extreme (shorts crowded)`,
            `OI-weighted funding: ${fmtPct(v, 4)} (threshold ${fmtPct(t.fundingLow, 4)})`,
            'Shorts are paying to stay short -> short leverage is crowded, upside squeeze risk.',
            `🕒 ${cfg.interval} candle · ${utcStamp(c.time)}`,
          ].join('\n'),
        });
      }
    }
  }

  // ---- liquidation spike
  if (liq?.length >= 1) {
    const c = last(liq);
    const longs = toNum(c.aggregated_long_liquidation_usd) || 0;
    const shorts = toNum(c.aggregated_short_liquidation_usd) || 0;
    const total = longs + shorts;
    if (total >= t.liqUsd) {
      const side = longs >= shorts ? 'longs' : 'shorts';
      signals.push({
        key: 'liq-spike',
        text: [
          `💥 ${coin} · Liquidation spike`,
          `Longs liquidated: ${fmtUsd(longs)}`,
          `Shorts liquidated: ${fmtUsd(shorts)}`,
          `Total: ${fmtUsd(total)} (dominant side: ${side})`,
          `🕒 ${cfg.interval} candle · ${utcStamp(c.time)} (may still be filling)`,
        ].join('\n'),
      });
    }
  }

  // ---- open interest change
  if (oi?.length >= 2) {
    const a = toNum(prev(oi).close);
    const b = toNum(last(oi).close);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0) {
      const pct = pctChange(a, b);
      if (Math.abs(pct) >= t.oiChangePct) {
        let context = 'Leverage is shifting fast.';
        if (price?.length >= 2) {
          const pp = toNum(prev(price).close);
          const pc = toNum(last(price).close);
          if (Number.isFinite(pp) && Number.isFinite(pc)) {
            const px = pctChange(pp, pc);
            if (pct > 0 && px > 0) context = 'Price up + OI up: new leveraged longs entering, trend reinforced.';
            else if (pct > 0 && px < 0) context = 'Price down + OI up: new shorts entering or longs trapped and averaging down.';
            else if (pct < 0 && px > 0) context = 'Price up + OI down: shorts closing / short squeeze, rally on deleveraging.';
            else context = 'Price down + OI down: positions being closed out (deleveraging or liquidations).';
          }
        }
        signals.push({
          key: pct > 0 ? 'oi-up' : 'oi-down',
          text: [
            `${pct > 0 ? '📈' : '📉'} ${coin} · Open interest ${fmtPct(pct, 1)}`,
            `OI: ${fmtUsd(a)} -> ${fmtUsd(b)}`,
            context,
            `🕒 ${cfg.interval} candle · ${utcStamp(last(oi).time)}`,
          ].join('\n'),
        });
      }
    }
  }

  // ---- price move
  if (price?.length >= 2) {
    const a = toNum(prev(price).close);
    const b = toNum(last(price).close);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0) {
      const pct = pctChange(a, b);
      if (Math.abs(pct) >= t.priceMovePct) {
        signals.push({
          key: pct > 0 ? 'price-up' : 'price-down',
          text: [
            `${pct > 0 ? '🚀' : '🩸'} ${coin} · Price ${fmtPct(pct)} (${cfg.interval})`,
            `${fmtPrice(a)} -> ${fmtPrice(b)} (${cfg.pair} on ${cfg.exchange})`,
            `🕒 candle · ${utcStamp(last(price).time)}`,
          ].join('\n'),
        });
      }
    }
  }

  return signals;
}

// ---------------------------------------------------------------- Telegram
async function sendTelegram(text) {
  if (DRY_RUN) {
    console.log(`\n----- [dry-run] Telegram message -----\n${text}\n--------------------------------------`);
    return;
  }
  if (!cfg.telegramToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is not set. Create a bot with @BotFather and paste the token into .env');
  }
  if (!cfg.telegramChatId) {
    throw new Error('TELEGRAM_CHAT_ID is not set. Send a message to your bot, then read your chat id from .env instructions in README.md');
  }

  const res = await fetch(`${TG_BASE}/bot${cfg.telegramToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: cfg.telegramChatId,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    throw new Error(`Telegram sendMessage failed: HTTP ${res.status} ${body.description || ''}`);
  }
  log(`Telegram message sent (id ${body.result?.message_id ?? '?'}).`);
}

// ---------------------------------------------------------------- poll cycle
function ensureKeys() {
  if (MOCK) return;
  if (!cfg.coinglassKey) {
    throw new Error('COINGLASS_API_KEY is not set. Get a key at https://www.coinglass.com/pricing and put it in .env (or use --mock).');
  }
}

async function fetchAll() {
  if (MOCK) {
    log('Mock mode: using built-in sample data.');
    return { price: MOCK_DATA.price, oi: MOCK_DATA.oi, funding: MOCK_DATA.funding, liq: MOCK_DATA.liq };
  }
  ensureKeys();
  const names = ['price', 'oi', 'funding', 'liq'];
  const fns = [fetchPrice, fetchOi, fetchFunding, fetchLiq];
  const results = await Promise.allSettled(fns.map((f) => f()));
  const out = {};
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') out[names[i]] = r.value;
    else log(`WARN: ${names[i]} fetch failed: ${r.reason?.message || r.reason}`);
  });
  if (Object.keys(out).length === 0) throw new Error('All CoinGlass requests failed.');
  return out;
}

async function pollOnce() {
  const data = await fetchAll();
  const signals = analyze(data);
  if (signals.length === 0) {
    log(`No signals above thresholds (${cfg.symbol}, ${cfg.interval}).`);
    return 0;
  }

  const state = loadState();
  const now = Date.now();
  const cooldownMs = cfg.cooldownMinutes * 60_000;
  let sent = 0;

  for (const s of signals) {
    const lastSent = state.sent[s.key] || 0;
    if (!DRY_RUN && now - lastSent < cooldownMs) {
      log(`Cooldown: ${s.key} (last sent ${Math.round((now - lastSent) / 60000)} min ago).`);
      continue;
    }
    await sendTelegram(s.text);
    if (!DRY_RUN) state.sent[s.key] = now;
    sent++;
  }
  if (!DRY_RUN) saveState(state);
  return sent;
}

// ---------------------------------------------------------------- modes
async function checkData() {
  const data = await fetchAll();
  for (const key of ['price', 'oi', 'funding', 'liq']) {
    const series = data[key];
    if (!series?.length) {
      console.log(`${key}: (no data)`);
      continue;
    }
    console.log(`${key}: latest candle ${JSON.stringify(last(series))}`);
  }
}

async function testTelegram() {
  await sendTelegram(
    `✅ CoinGlass signal bot test\nIf you can read this, the Telegram side works.\n${utcStamp(Date.now())}`,
  );
}

async function watch() {
  let running = true;
  process.on('SIGINT', () => {
    log('Stopping after the current poll...');
    running = false;
  });
  log(`Watching ${cfg.symbol} every ${cfg.pollSeconds}s (interval ${cfg.interval}). Ctrl+C to stop.`);
  while (running) {
    try {
      await pollOnce();
    } catch (err) {
      log(`Poll failed: ${err.message}`);
    }
    await sleep(cfg.pollSeconds * 1000);
  }
}

// ---------------------------------------------------------------- main
async function main() {
  log(`CoinGlass -> Telegram bot | ${cfg.symbol} | interval ${cfg.interval}${DRY_RUN ? ' | dry-run' : ''}${MOCK ? ' | mock' : ''}`);
  if (flags.has('--test-telegram')) return testTelegram();
  if (flags.has('--check-data')) return checkData();
  if (flags.has('--watch')) return watch();
  await pollOnce();
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exitCode = 1;
});
