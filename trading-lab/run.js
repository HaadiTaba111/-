#!/usr/bin/env node
/**
 * Entry point. Chooses a feed, builds the stack, and starts the paper loop.
 *
 *   node run.js                      synthetic, 30 symbols' worth of one, fast
 *   node run.js --feed csv --csv data/btc.csv
 *   node run.js --feed bybit --symbol BTCUSDT --interval 1m
 *   node run.js --port 8787 --speed 20
 *
 * --speed N replays synthetic candles N times faster than real time, so a paper
 * trading session that would take hours happens in minutes. That is the only
 * way this is testable on a phone before trusting it with anything.
 */
import { parseArgs } from 'node:util';
import { mkdir } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { Database } from './engine/db.js';
import { CostModel } from './engine/costs.js';
import { Engine } from './engine/engine.js';
import { MomentumScalpStrategy, RISK_PROFILES } from './engine/strategy.js';
import { AutoTrader } from './engine/auto.js';
import {
  syntheticCandles, csvFeed, bybitFeed, normaliseInterval, TIMEFRAME_MINUTES,
} from './engine/feed.js';
import { createServer } from './server.js';

const { values: args } = parseArgs({
  options: {
    feed: { type: 'string', default: 'synthetic' },
    symbol: { type: 'string', default: 'BTCUSDT' },
    symbols: { type: 'string', default: 'BTCUSDT,ETHUSDT,SOLUSDT' },
    csv: { type: 'string' },
    interval: { type: 'string', default: '1m' },
    port: { type: 'string', default: '8787' },
    speed: { type: 'string', default: '1' },
    equity: { type: 'string', default: '1000' },
    profile: { type: 'string', default: 'medium' },
    db: { type: 'string', default: 'data/lab.sqlite' },
    'no-auto': { type: 'boolean', default: false },
  },
});

const SYMBOLS = String(args.symbols).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const INTERVAL = normaliseInterval(args.interval);
const TIMEFRAME = TIMEFRAME_MINUTES[INTERVAL] || 1;
const SPEED = Math.max(0.1, Number(args.speed) || 1);
const PORT = Number(args.port) || 8787;

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------
class SyntheticFeed {
  constructor(symbols, { timeframeMinutes, speed }) {
    this.symbols = symbols;
    this.timeframeMinutes = timeframeMinutes;
    this.speed = speed;
    this.series = new Map();
    this.cursor = new Map();
  }

  async init() {
    for (const symbol of this.symbols) {
      // 900 candles of history so the strategy has context on the first tick,
      // regenerated per symbol but seeded by name so runs are reproducible.
      this.series.set(symbol, syntheticCandles({
        symbol, count: 900, timeframeMinutes: this.timeframeMinutes,
      }));
      this.cursor.set(symbol, 240);
    }
  }

  /** Advance every symbol by one candle. Returns [{symbol, candle}]. */
  step() {
    const out = [];
    for (const symbol of this.symbols) {
      const series = this.series.get(symbol);
      let cursor = this.cursor.get(symbol);
      cursor += 1;
      if (cursor >= series.length) {
        // extend the series rather than stopping: an infinite paper session
        series.push(...syntheticCandles({
          symbol, count: 400, timeframeMinutes: this.timeframeMinutes,
          startPrice: series.at(-1).close,
          startTime: series.at(-1).ts + this.timeframeMinutes * 60_000,
          seed: Math.floor(Math.random() * 1e9),
        }));
      }
      this.cursor.set(symbol, cursor);
      out.push({ symbol, candle: series[cursor] });
    }
    return out;
  }

  candles(symbol) {
    const cursor = this.cursor.get(symbol) ?? 0;
    return this.series.get(symbol).slice(Math.max(0, cursor - 200), cursor + 1);
  }

  price(symbol) {
    const series = this.series.get(symbol);
    if (!series) return 0;
    return series[this.cursor.get(symbol)]?.close || 0;
  }

  candleVolume(symbol) {
    const series = this.series.get(symbol);
    return series?.[this.cursor.get(symbol)]?.volume || 0;
  }

  marks() {
    const out = {};
    for (const symbol of this.symbols) out[symbol] = this.price(symbol);
    return out;
  }

  describe() {
    return {
      kind: 'synthetic',
      symbols: this.symbols,
      speed: this.speed,
      note: 'seeded and reproducible; no network',
    };
  }
}

class StaticFeed {
  constructor(candlesBySymbol) {
    this.series = new Map(Object.entries(candlesBySymbol).map(([k, v]) => [k.toUpperCase(), v]));
  }

  price(symbol) { return this.series.get(symbol)?.at(-1)?.close || 0; }
  candleVolume(symbol) { return this.series.get(symbol)?.at(-1)?.volume || 0; }
  candles(symbol) { return this.series.get(symbol) || []; }
  marks() {
    const out = {};
    for (const symbol of this.series.keys()) out[symbol] = this.price(symbol);
    return out;
  }
  describe() { return { kind: 'static', symbols: [...this.series.keys()] }; }
  async init() { return this; }
}

async function buildFeed() {
  if (args.feed === 'csv') {
    if (!args.csv) throw new Error('--feed csv needs --csv <file>');
    const candles = await csvFeed(args.csv);
    console.log(`[feed] csv ${args.csv}: ${candles.length} candles`);
    return new StaticFeed({ [args.symbol.toUpperCase()]: candles });
  }
  if (args.feed === 'bybit') {
    const series = {};
    for (const symbol of SYMBOLS) {
      series[symbol] = await bybitFeed({ symbol, interval: INTERVAL, limit: 600 });
      console.log(`[feed] bybit ${symbol}: ${series[symbol].length} candles`);
    }
    return new StaticFeed(series);
  }
  const feed = new SyntheticFeed(SYMBOLS, { timeframeMinutes: TIMEFRAME, speed: SPEED });
  await feed.init();
  return feed;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
async function main() {
  await mkdir('data', { recursive: true }).catch(() => {});
  // An absolute --db path (e.g. /sdcard/TwinPane/lab.sqlite on a phone) must not
  // be joined onto the working directory; that silently produced an unopenable path.
  const dbPath = args.db === ':memory:' || isAbsolute(args.db)
    ? args.db
    : join(process.cwd(), args.db);
  const db = new Database(dbPath);
  const profile = RISK_PROFILES[args.profile] || RISK_PROFILES.medium;

  const costs = new CostModel({
    // Taker fee for a typical mid-tier VIP on a major futures venue. This is an
    // assumption, not a fact: replace it with your own account's rate.
    takerFeeBps: 5.5,
    makerFeeBps: 2.0,
    halfSpreadBps: 1.0,
    slippageModel: 'volume_aware',
    slippageBpsAtOnePercent: 3.0,
    maxSlippageBps: 40.0,
    fundingBpsPer8h: 1.0,
  });

  const engine = new Engine({
    db,
    costs,
    timeframeMinutes: TIMEFRAME,
    initialEquity: Number(args.equity) || 1000,
  });

  const strategy = new MomentumScalpStrategy(profile);
  const auto = new AutoTrader({
    engine,
    strategy,
    settings: {
      maxOpenPositions: profile.maxOpenPositions,
      cooldownSec: profile.cooldownSec,
      maxHoldMinutes: profile.maxHoldMinutes,
      dailyLossLimitPct: profile.dailyLossLimitPct,
      orderMargin: profile.orderMargin,
      leverage: profile.leverage,
      orderType: 'market',
    },
  });

  const feed = await buildFeed();
  const app = createServer({ engine, auto, db, feed });
  const address = await app.listen(PORT);
  const isSynthetic = args.feed === 'synthetic';

  console.log(`
  Trading Lab  ·  paper only, no exchange keys
  ─────────────────────────────────────────────────
  dashboard : http://localhost:${address.port}
  feed      : ${args.feed} ${isSynthetic ? `x${SPEED}` : ''}
  symbols   : ${SYMBOLS.join(', ')}
  timeframe : ${TIMEFRAME}m
  profile   : ${args.profile}
  database  : ${args.db}
  ─────────────────────────────────────────────────
  Costs charged per trade: taker ${costs.s.takerFeeBps} bps,
  maker ${costs.s.makerFeeBps} bps, half-spread ${costs.s.halfSpreadBps} bps,
  slippage anchored at ${costs.s.slippageBpsAtOnePercent} bps per 1% of candle volume,
  funding ${costs.s.fundingBpsPer8h} bps per 8h.
`);

  if (!args['no-auto'] && isSynthetic) {
    auto.start();
    console.log('[auto] started on synthetic data');
  }

  if (isSynthetic) {
    // One tick per synthetic candle. At speed 20 a 2-hour session runs in 6 min.
    const tickMs = Math.max(40, Math.round((TIMEFRAME * 60_000) / SPEED / 40));
    let ticks = 0;
    const timer = setInterval(() => {
      const batch = feed.step();
      const now = candleNow(batch);
      // The synthetic clock is the candle timestamp, not the wall clock. Without
      // this, a run at 120x made maxHoldMinutes and the cooldown timer see a few
      // real seconds instead of the hours of market time that had actually
      // passed, so time-based exits never fired.
      auto.now = () => now;
      for (const { symbol, candle } of batch) {
        ticks += 1;
        engine.onCandle({
          high: candle.high, low: candle.low, close: candle.close,
          volume: candle.volume, now: candle.ts,
        });
        auto.onMarket({
          symbol,
          price: candle.close,
          candles: feed.candles(symbol),
          now: candle.ts,
        });
      }
      auto.enforceMaxHold(now);
      if (ticks % 200 === 0) {
        const snapshot = engine.snapshot(candleNow(batch));
        app.broadcast({ type: 'equity', data: snapshot });
        console.log(`[tick ${ticks}] equity ${snapshot.equity.toFixed(2)} `
          + `drawdown ${snapshot.drawdownPct.toFixed(2)}% `
          + `open ${engine.positions.size}`);
      }
    }, tickMs);
    process.on('SIGINT', async () => {
      clearInterval(timer);
      console.log('\n[stop] flushing state');
      engine.snapshot();
      await app.close();
      db.close();
      process.exit(0);
    });
  }
}

function candleNow(batch) {
  return batch.length ? Math.max(...batch.map(item => item.candle.ts)) : Date.now();
}

main().catch((error) => {
  console.error('[fatal]', error);
  process.exit(1);
});
