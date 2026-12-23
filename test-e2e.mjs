#!/usr/bin/env node
/**
 * End-to-end test for bot.mjs without any real API keys.
 *
 * Starts one local HTTP server that imitates both the CoinGlass API
 * (returns fixture candles) and the Telegram Bot API (records sendMessage
 * calls), then runs the bot as a child process pointed at it.
 *
 * Run: node test-e2e.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const T = Date.UTC(2026, 11, 21, 0, 0, 0);
const H4 = 4 * 3600e3;

const FIXTURES = {
  '/api/futures/price/history': [
    { time: T - H4, open: '45300', high: '45400', low: '44950', close: '45900', volume_usd: '520000000' },
    { time: T, open: '45900', high: '46010', low: '44680', close: '44800', volume_usd: '610000000' },
  ],
  '/api/futures/open-interest/aggregated-history': [
    { time: T - H4, open: '51800000000', high: '52100000000', low: '51650000000', close: '52000000000' },
    { time: T, open: '52000000000', high: '53800000000', low: '51950000000', close: '53620000000' },
  ],
  '/api/futures/funding-rate/oi-weight-history': [
    { time: T - H4, open: '0.012', high: '0.015', low: '0.011', close: '0.012' },
    { time: T, open: '0.012', high: '0.043', low: '0.012', close: '0.041' },
  ],
  '/api/futures/liquidation/aggregated-history': [
    { time: T - H4, aggregated_long_liquidation_usd: 8100000, aggregated_short_liquidation_usd: 2200000 },
    { time: T, aggregated_long_liquidation_usd: 120000000, aggregated_short_liquidation_usd: 2000000 },
  ],
};

const telegram = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://local');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (url.pathname.startsWith('/bot') && url.pathname.endsWith('/sendMessage')) {
      telegram.push(JSON.parse(body));
      res.end(JSON.stringify({ ok: true, result: { message_id: telegram.length } }));
      return;
    }
    const fx = FIXTURES[url.pathname];
    if (fx) {
      res.end(JSON.stringify({ code: '0', msg: 'success', data: fx }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: '404', msg: 'unknown endpoint' }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bot-')), 'state.json');

function runBot(extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['bot.mjs', '--once'], {
      cwd: ROOT,
      env: {
        ...process.env,
        COINGLASS_API_BASE: `http://127.0.0.1:${port}`,
        TELEGRAM_API_BASE: `http://127.0.0.1:${port}`,
        COINGLASS_API_KEY: 'test-key',
        TELEGRAM_BOT_TOKEN: '123:abc',
        TELEGRAM_CHAT_ID: '42',
        STATE_FILE: stateFile,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

let failures = 0;
function check(cond, msg) {
  if (cond) {
    console.log(`PASS: ${msg}`);
  } else {
    console.log(`FAIL: ${msg}`);
    failures++;
  }
}

// ---- run 1: all four signals fire and are sent to Telegram
let r = await runBot();
check(r.code === 0, 'run 1 exits cleanly');
check(telegram.length === 4, `run 1 sent 4 Telegram messages (got ${telegram.length})`);
check(telegram.every((m) => m.chat_id === '42'), 'every message targets chat 42');
check(
  telegram.some((m) => m.text.includes('Funding extreme') && m.text.includes('0.0410%')),
  'funding message contains the weighted rate',
);
check(
  telegram.some((m) => m.text.includes('Liquidation spike') && m.text.includes('$120.00M')),
  'liquidation message contains the spike size',
);
check(
  telegram.some((m) => m.text.includes('Open interest +3.1%')),
  'OI message contains the change',
);
check(
  telegram.some((m) => m.text.includes('Price -2.40%')),
  'price message contains the move',
);

// ---- run 2: same data, cooldown suppresses duplicates
r = await runBot();
check(r.code === 0, 'run 2 exits cleanly');
check(telegram.length === 4, `run 2 sent nothing new, cooldown works (total ${telegram.length})`);
check(r.out.includes('Cooldown'), 'run 2 logs cooldown skips');

// ---- run 3: fresh state, impossible thresholds -> no messages
fs.rmSync(stateFile, { force: true });
r = await runBot({
  FUNDING_HIGH_PCT: '99',
  FUNDING_LOW_PCT: '-99',
  LIQUIDATION_USD: '999999999999',
  OI_CHANGE_PCT: '99',
  PRICE_MOVE_PCT: '99',
});
check(r.code === 0, 'run 3 exits cleanly');
check(telegram.length === 4, `run 3 sent nothing below thresholds (total ${telegram.length})`);

// ---- run 4: CoinGlass errors are handled without crashing
fs.rmSync(stateFile, { force: true });
r = await runBot({ COINGLASS_API_BASE: `http://127.0.0.1:${port}/nope` });
check(r.code === 1, 'run 4 fails cleanly when every request fails');

server.close();
console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`}`);
process.exitCode = failures === 0 ? 0 : 1;
