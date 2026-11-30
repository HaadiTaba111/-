/**
 * API tests. These run the real server on an ephemeral port and speak HTTP to
 * it, so the wiring (routes, JSON shapes, error codes) is covered for real
 * instead of being mocked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../engine/db.js';
import { Engine } from '../engine/engine.js';
import { CostModel } from '../engine/costs.js';
import { MomentumScalpStrategy, RISK_PROFILES } from '../engine/strategy.js';
import { AutoTrader } from '../engine/auto.js';
import { syntheticCandles } from '../engine/feed.js';
import { createServer, computeMetrics } from '../server.js';

class TestFeed {
  constructor(symbols = ['BTCUSDT', 'ETHUSDT']) {
    this.symbols = symbols;
    this.series = new Map(symbols.map(symbol => [symbol, syntheticCandles({ symbol, count: 300 })]));
  }
  price(symbol) { return this.series.get(symbol)?.at(-1)?.close || 0; }
  candleVolume(symbol) { return this.series.get(symbol)?.at(-1)?.volume || 0; }
  candles(symbol) { return this.series.get(symbol) || []; }
  marks() {
    const out = {};
    for (const symbol of this.symbols) out[symbol] = this.price(symbol);
    return out;
  }
  describe() { return { kind: 'test', symbols: this.symbols }; }
}

async function boot() {
  const db = new Database(':memory:');
  const engine = new Engine({ db, costs: new CostModel(), timeframeMinutes: 1, initialEquity: 1000 });
  const auto = new AutoTrader({
    engine,
    strategy: new MomentumScalpStrategy({ ...RISK_PROFILES.high, minScore: 10 }),
    settings: {},
  });
  const feed = new TestFeed();
  const app = createServer({ engine, auto, db, feed });
  await app.listen(0, '127.0.0.1');
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  const call = async (path, options = {}) => {
    const response = await fetch(base + path, {
      headers: { 'content-type': 'application/json' },
      ...options,
    });
    return { status: response.status, body: await response.json() };
  };
  const post = (path, body = {}) => call(path, { method: 'POST', body: JSON.stringify(body) });

  return { db, engine, auto, feed, app, call, post, base };
}

test('health reports the feed and paper mode', async () => {
  const { call, app } = await boot();
  const { status, body } = await call('/api/health');
  assert.equal(status, 200);
  assert.equal(body.mode, 'paper');
  assert.equal(body.feed.kind, 'test');
  await app.close();
});

test('opening and closing a manual trade via HTTP records a full breakdown', async () => {
  const { post, app } = await boot();
  const open = await post('/api/trade/open', {
    symbol: 'BTCUSDT', side: 'LONG', notional: 500, leverage: 2,
  });
  assert.equal(open.status, 201);
  assert.ok(open.body.tradeId);

  const close = await post('/api/trade/close', { tradeId: open.body.tradeId });
  assert.equal(close.status, 200);
  const labels = close.body.breakdown.map(row => row.label);
  for (const label of ['Gross PnL', 'Fee entry', 'Fee exit',
    'Slippage entry', 'Slippage exit', 'Spread', 'Funding', 'Net PnL']) {
    assert.ok(labels.includes(label), `breakdown is missing ${label}`);
  }
  // the breakdown rows must add up to the net line
  const sum = close.body.breakdown
    .filter(row => row.kind !== 'net')
    .reduce((total, row) => total + Number(row.value), 0);
  const netRow = close.body.breakdown.find(row => row.label === 'Net PnL');
  assert.ok(Math.abs(sum - netRow.value) < 1e-9,
    `breakdown sums to ${sum} but net says ${netRow.value}`);
  await app.close();
});

test('a bad request returns 400 with a readable message, not a crash', async () => {
  const { post, app } = await boot();
  const bad = await post('/api/trade/open', { symbol: 'BTCUSDT', side: 'SIDEWAYS' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /side must be/);
  // and the server is still alive afterwards
  const health = await post('/api/auto/stop');
  assert.equal(health.status, 200);
  await app.close();
});

test('closing an unknown trade is a 404', async () => {
  const { post, app } = await boot();
  const result = await post('/api/trade/close', { tradeId: 'nope' });
  assert.equal(result.status, 404);
  await app.close();
});

test('the auto endpoints flip the running flag', async () => {
  const { post, call, app } = await boot();
  await post('/api/auto/start');
  let state = await call('/api/state');
  assert.equal(state.body.auto.running, true);
  await post('/api/auto/stop');
  state = await call('/api/state');
  assert.equal(state.body.auto.running, false);
  await app.close();
});

test('auto parameters are validated into numbers', async () => {
  const { post, call, app } = await boot();
  await post('/api/auto/params', {
    orderMargin: '80', leverage: '10', maxOpenPositions: '1', dailyLossLimitPct: '2.5',
  });
  const state = await call('/api/state');
  assert.equal(state.body.auto.settings.orderMargin, 80);
  assert.equal(state.body.auto.settings.leverage, 10);
  assert.equal(state.body.auto.settings.maxOpenPositions, 1);
  await app.close();
});

test('panic closes every open position', async () => {
  const { post, call, app } = await boot();
  await post('/api/trade/open', { symbol: 'BTCUSDT', side: 'LONG', notional: 100 });
  await post('/api/trade/open', { symbol: 'ETHUSDT', side: 'SHORT', notional: 100 });
  let state = await call('/api/state');
  assert.equal(state.body.positions.length, 2);

  const panic = await post('/api/panic');
  assert.equal(panic.body.closed, 2);
  state = await call('/api/state');
  assert.equal(state.body.positions.length, 0);
  await app.close();
});

test('reset wipes history and restores the initial equity', async () => {
  const { post, call, app } = await boot();
  const open = await post('/api/trade/open', { symbol: 'BTCUSDT', side: 'LONG', notional: 100 });
  await post('/api/trade/close', { tradeId: open.body.tradeId });
  let metrics = await call('/api/metrics');
  assert.equal(metrics.body.count, 1);

  await post('/api/account/reset');
  metrics = await call('/api/metrics');
  assert.equal(metrics.body.count, 0);
  const state = await call('/api/state');
  assert.equal(state.body.equity, 1000);
  await app.close();
});

test('the history endpoint filters by source', async () => {
  const { post, call, app } = await boot();
  const manual = await post('/api/trade/open', { symbol: 'BTCUSDT', side: 'LONG', notional: 100 });
  await post('/api/trade/close', { tradeId: manual.body.tradeId });

  const manualOnly = await call('/api/trades?source=manual');
  assert.equal(manualOnly.body.trades.length, 1);
  const autoOnly = await call('/api/trades?source=auto');
  assert.equal(autoOnly.body.trades.length, 0);
  await app.close();
});

test('metrics separate auto and manual and always derive from net', () => {
  const trades = [
    { status: 'closed', source: 'auto', grossPnl: 10, netPnl: 6, feeEntry: 2, feeExit: 2,
      slippageEntry: 0, slippageExit: 0, spreadCost: 0, fundingPaid: 0, totalCosts: 4, exitTime: 1 },
    { status: 'closed', source: 'manual', grossPnl: -5, netPnl: -8, feeEntry: 1.5, feeExit: 1.5,
      slippageEntry: 0, slippageExit: 0, spreadCost: 0, fundingPaid: 0, totalCosts: 3, exitTime: 2 },
    { status: 'open', source: 'auto', grossPnl: null, netPnl: null, exitTime: null },
  ];
  const all = computeMetrics(trades);
  assert.equal(all.count, 2, 'open trades must not be counted');
  assert.equal(all.netPnl, -2);
  assert.equal(all.wins, 1);
  assert.equal(all.winRate, 50, 'win rate uses net PnL, never gross');
  assert.equal(all.totalCosts, 7);
});

test('static files are served and path traversal is refused', async () => {
  const { base, app } = await boot();
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /Trading Lab/);

  const escape = await fetch(`${base}/../package.json`);
  assert.ok([403, 404].includes(escape.status), `traversal returned ${escape.status}`);
  await app.close();
});
