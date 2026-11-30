/**
 * Data feeds. Three of them, and the choice is always explicit.
 *
 * Why this matters for this user: exchange REST endpoints are unreachable from
 * Iran. A feed that silently substitutes synthetic candles for real ones would
 * make every result meaningless, so this file has no fallback path at all. If
 * you ask for 'bybit' and the network is down, you get an error and the
 * dashboard says so — exactly what the old server.js already did right.
 *
 *   synthetic  seeded, reproducible, no network. Deterministic by design:
 *              the same seed always produces the same candles, so a PnL number
 *              can be reproduced tomorrow.
 *   csv        a local file of candles. The first-class offline path.
 *   bybit      live public market data (no API key, public endpoints only).
 */
import { readFile } from 'node:fs/promises';

/**
 * Seeded PRNG (mulberry32). Deterministic and dependency-free — the old code
 * used Math.random() and sin(Date.now()), so no two runs were comparable.
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const BASE_PRICES = {
  BTCUSDT: 65000, ETHUSDT: 3400, SOLUSDT: 145, XRPUSDT: 0.52, BNBUSDT: 585,
  DOGEUSDT: 0.12, ADAUSDT: 0.41, AVAXUSDT: 28, LINKUSDT: 14, TONUSDT: 7,
};

/**
 * Generate `count` one-minute candles with a volatility regime that changes
 * slowly, so the strategy actually sees both trending and quiet stretches.
 *
 * `hotTails` injects occasional volume/momentum bursts at the end of the series:
 * without them a momentum strategy has nothing to react to and every run is
 * flat, which tells you nothing about the cost model.
 */
export function syntheticCandles({
  symbol = 'BTCUSDT',
  count = 600,
  seed = null,
  startPrice = null,
  timeframeMinutes = 1,
  startTime = null,
  volatility = 0.0012,
} = {}) {
  const actualSeed = seed === null ? hashSeed(symbol) : seed;
  const random = mulberry32(actualSeed);
  const base = startPrice ?? BASE_PRICES[symbol] ?? 100;
  const start = startTime ?? Date.now() - count * timeframeMinutes * 60_000;

  // gaussian-ish noise from the average of three uniforms
  const noise = () => (random() + random() + random() - 1.5) * 2;

  const candles = [];
  let price = base;
  let drift = 0;
  let vol = volatility;

  for (let index = 0; index < count; index += 1) {
    // every ~80 candles the regime shifts: trend direction, strength, vol
    if (index % 80 === 0) {
      drift = (random() - 0.45) * 0.0006;
      vol = volatility * (0.6 + random() * 1.4);
    }
    const burst = random() < 0.03;
    const move = drift + noise() * vol * (burst ? 3.2 : 1);
    const open = price;
    price = Math.max(base * 0.2, open * (1 + move));
    const wick = Math.abs(move) * 0.7 + vol * 0.5;
    const high = Math.max(open, price) * (1 + random() * wick);
    const low = Math.min(open, price) * (1 - random() * wick);
    const volume = (900 + random() * 900) * (burst ? 2.2 + random() * 2.5 : 1);

    candles.push({
      ts: start + index * timeframeMinutes * 60_000,
      open, high, low,
      close: price,
      volume,
    });
  }
  return candles;
}

/**
 * Parse a CSV of candles.
 *
 * Accepts the column names used by TradingView exports and by every exchange
 * dump we have seen: time/ts/timestamp/date, open/o, high/h, low/l, close/c,
 * volume/v. A missing volume column is not silently treated as zero — the old
 * code did that and then produced no signals at all with no error, which is the
 * worst possible failure mode. Here it throws unless you say `allowMissingVolume`.
 */
export function parseCsv(text, { allowMissingVolume = false } = {}) {
  const lines = String(text).split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));
  if (!lines.length) throw new Error('CSV is empty');

  const delimiter = lines[0].includes(';') ? ';' : ',';
  const header = lines[0].split(delimiter).map(cell => cell.trim().toLowerCase().replace(/"/g, ''));

  const aliases = {
    ts: ['ts', 'timestamp', 'time', 'date', 'datetime', 'open time', 'opentime'],
    open: ['open', 'o'],
    high: ['high', 'h'],
    low: ['low', 'l'],
    close: ['close', 'c', 'price'],
    volume: ['volume', 'v', 'vol', 'basevolume', 'base_volume'],
  };
  const index = {};
  for (const [field, names] of Object.entries(aliases)) {
    index[field] = header.findIndex(name => names.includes(name));
  }
  for (const required of ['ts', 'open', 'high', 'low', 'close']) {
    if (index[required] === -1) {
      throw new Error(`CSV is missing a ${required} column (found: ${header.join(', ')})`);
    }
  }
  if (index.volume === -1 && !allowMissingVolume) {
    throw new Error(
      'CSV has no volume column. Volume drives the strategy and the slippage model; '
      + 'pass allowMissingVolume to accept zeros, or export a file with volume.',
    );
  }

  const candles = [];
  for (let lineNumber = 1; lineNumber < lines.length; lineNumber += 1) {
    const cells = lines[lineNumber].split(delimiter);
    const tsRaw = cells[index.ts]?.trim().replace(/"/g, '');
    if (!tsRaw) continue;
    let ts = Number(tsRaw);
    if (!Number.isFinite(ts)) {
      // "2024-01-01" or "2024-01-01 12:00:00"
      ts = Date.parse(tsRaw.replace(' ', 'T'));
    } else if (ts < 1e11) {
      ts *= 1000;              // seconds -> milliseconds
    }
    if (!Number.isFinite(ts)) continue;

    const candle = {
      ts,
      open: Number(cells[index.open]),
      high: Number(cells[index.high]),
      low: Number(cells[index.low]),
      close: Number(cells[index.close]),
      volume: index.volume === -1 ? 0 : Number(cells[index.volume]),
    };
    if (![candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) continue;
    candles.push(candle);
  }
  if (!candles.length) throw new Error('CSV contained no usable candle rows');
  candles.sort((a, b) => a.ts - b.ts);
  return candles;
}

export async function csvFeed(filePath, options = {}) {
  const text = await readFile(filePath, 'utf8');
  return parseCsv(text, options);
}

/**
 * Bybit V5 kline, public endpoint, no key.
 *
 * The endpoint returns candles newest-first; we reverse so the array is
 * chronological like every other feed. `limit` is capped at 1000 by the exchange,
 * which the old code ignored (it asked for 2000 and silently got less).
 */
export async function bybitFeed({
  symbol = 'BTCUSDT',
  interval = '1',
  limit = 300,
  baseUrl = 'https://api.bybit.com',
  timeoutMs = 8000,
} = {}) {
  const safeLimit = Math.min(Number(limit) || 300, 1000);
  const url = `${baseUrl}/v5/market/kline?category=linear&symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${safeLimit}`;
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Bybit HTTP ${response.status}`);
  const body = await response.json();
  if (body.retCode !== 0) throw new Error(`Bybit error ${body.retCode}: ${body.retMsg}`);

  return (body.result?.list || [])
    .map(row => ({
      ts: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
    }))
    .sort((a, b) => a.ts - b.ts);
}

/** TradingView-style numbered intervals -> Bybit's interval codes. */
export const INTERVAL_MAP = Object.freeze({
  '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30',
  '1h': '60', '2h': '120', '4h': '240', '6h': '360', '12h': '720',
  '1d': 'D', '1w': 'W',
});

export function normaliseInterval(interval) {
  const key = String(interval).trim().toLowerCase();
  return INTERVAL_MAP[key] || (/^[0-9]+$/.test(key) ? key : '1');
}

export const TIMEFRAME_MINUTES = Object.freeze({
  '1': 1, '3': 3, '5': 5, '15': 15, '30': 30,
  '60': 60, '120': 120, '240': 240, '360': 360, '720': 720, 'D': 1440, 'W': 10080,
});
