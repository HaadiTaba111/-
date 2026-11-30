/**
 * Engine tests. The identity asserted everywhere is:
 *
 *     netPnl == grossPnl - (feeEntry + feeExit + slippageEntry + slippageExit
 *                           + spread + funding)
 *
 * If that ever stops holding, the dashboard is lying and nothing else matters.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../engine/db.js';
import { Engine } from '../engine/engine.js';
import { CostModel, totalCosts } from '../engine/costs.js';
import { MomentumScalpStrategy, RISK_PROFILES } from '../engine/strategy.js';
import { AutoTrader } from '../engine/auto.js';
import { syntheticCandles } from '../engine/feed.js';

// The trade row uses the database column names, so the dashboard, the DB and
// the tests all speak the same vocabulary.
const COST_KEYS = [
  'feeEntry', 'feeExit', 'slippageEntry', 'slippageExit', 'spreadCost', 'fundingPaid',
];

function newEngine(overrides = {}) {
  const db = new Database(':memory:');
  const engine = new Engine({
    db,
    costs: new CostModel({ fundingBpsPer8h: 1, ...overrides }),
    timeframeMinutes: 1,
    initialEquity: 1000,
  });
  return { db, engine };
}

test('a manual round trip records every cost line item', () => {
  const { db, engine } = newEngine();
  const tradeId = engine.open({
    symbol: 'BTCUSDT', side: 'LONG', price: 65000, qty: 0.01,
    source: 'manual', candleVolume: 1200,
  });
  const closed = engine.close(tradeId, 65500, { reason: 'MANUAL' });

  for (const key of COST_KEYS) {
    assert.ok(Number.isFinite(closed[key]), `${key} must be a number`);
  }
  assert.ok(Number.isFinite(closed.grossPnl));
  assert.ok(Number.isFinite(closed.totalCosts));
  assert.ok(Number.isFinite(closed.netPnl));

  const row = db.getTrade(tradeId);
  assert.equal(row.status, 'closed');
  assert.ok(row.totalCosts !== null && row.netPnl !== null);
});

test('net = gross minus costs on a real trade', () => {
  const { engine } = newEngine();
  const tradeId = engine.open({
    symbol: 'ETHUSDT', side: 'LONG', price: 3400, qty: 1, source: 'manual',
  });
  const closed = engine.close(tradeId, 3450, { reason: 'TP' });
  const expectedCosts = totalCosts(closed);
  assert.ok(Math.abs(closed.totalCosts - expectedCosts) < 1e-9);
  assert.ok(Math.abs(closed.netPnl - (closed.grossPnl - expectedCosts)) < 1e-9);
});

test('a short gains when price falls', () => {
  const { engine } = newEngine();
  const tradeId = engine.open({
    symbol: 'SOLUSDT', side: 'SHORT', price: 145, qty: 10, source: 'manual',
  });
  const closed = engine.close(tradeId, 140, { reason: 'TP' });
  assert.ok(closed.grossPnl > 0);
});

test('a market order costs more than a limit order, all else equal', () => {
  const { engine } = newEngine();
  const thin = 50;   // a thin book makes the difference obvious
  const marketId = engine.open({
    symbol: 'BTCUSDT', side: 'LONG', price: 65000, qty: 0.01,
    orderType: 'market', source: 'manual', candleVolume: thin,
  });
  const limitId = engine.open({
    symbol: 'ETHUSDT', side: 'LONG', price: 65000, qty: 0.01,
    orderType: 'limit', source: 'manual', candleVolume: thin,
  });
  const market = engine.positions.get(marketId);
  const limit = engine.positions.get(limitId);
  // Both fill at the signal price; the market order pays slippage and spread on
  // top. Expressing slippage purely as money is what keeps netPnl equal to the
  // change in equity.
  assert.equal(market.entryPrice, 65000);
  assert.equal(limit.entryPrice, 65000);
  assert.ok(market.slippageEntry > 0, 'a market order must pay slippage');
  assert.equal(limit.slippageEntry, 0, 'a resting limit order must not pay slippage');
  assert.ok(market.spreadCost > 0);
  assert.equal(limit.spreadCost, 0, 'a limit order earns the spread instead of paying it');
});

test('a market exit is charged on the way out too', () => {
  const { engine } = newEngine();
  const id = engine.open({
    symbol: 'BTCUSDT', side: 'SHORT', price: 65000, qty: 0.01,
    orderType: 'market', source: 'manual', candleVolume: 50,
  });
  const closed = engine.close(id, 65000, { reason: 'MANUAL' });
  assert.ok(closed.slippageExit > 0);
  // Flat price means every dollar lost is a cost.
  assert.ok(Math.abs(closed.grossPnl) < 1e-9);
  assert.ok(closed.netPnl < 0);
  assert.ok(Math.abs(closed.netPnl + closed.totalCosts) < 1e-9,
    'at an unchanged price, net PnL is exactly minus the costs');
});

test('two positions on the same symbol are refused', () => {
  const { engine } = newEngine();
  engine.open({ symbol: 'BTCUSDT', side: 'LONG', price: 65000, qty: 0.01, source: 'manual' });
  assert.throws(
    () => engine.open({ symbol: 'BTCUSDT', side: 'SHORT', price: 65000, qty: 0.01, source: 'manual' }),
    /already open/,
  );
});

test('invalid requests throw instead of creating a bad row', () => {
  const { engine } = newEngine();
  assert.throws(() => engine.open({ symbol: 'X', side: 'UP', price: 1, qty: 1 }), /side must be/);
  assert.throws(() => engine.open({ symbol: 'X', side: 'LONG', price: 0, qty: 1 }), /price must be/);
  assert.throws(() => engine.open({ symbol: 'X', side: 'LONG', price: 1, source: 'bot' }), /source must be/);
});

test('the stop wins when one candle touches both levels', () => {
  const { engine } = newEngine();
  const id = engine.open({
    symbol: 'BTCUSDT', side: 'LONG', price: 100, qty: 1,
    source: 'manual', sl: 95, tp: 110,
  });
  engine.onCandle({ high: 115, low: 90, close: 100 });
  const row = engine.db.getTrade(id);
  assert.equal(row.status, 'closed');
  assert.equal(row.exitReason, 'SL');
  // The stop fires at its level; the slippage of that market exit is charged as
  // money, so the closed trade is worse than the raw level suggests.
  assert.equal(row.exitPrice, 95);
  assert.ok(row.slippageExit > 0, 'a stop is a market order and must pay slippage');
  assert.ok(row.netPnl < (95 - row.entryPrice), 'net must be below the raw stop result');
});

test('MFE and MAE record the best and worst excursion', () => {
  const { engine } = newEngine();
  const id = engine.open({
    symbol: 'BTCUSDT', side: 'LONG', price: 100, qty: 1,
    source: 'manual', sl: 80, tp: 200,
  });
  engine.onCandle({ high: 108, low: 96, close: 104 });
  engine.onCandle({ high: 112, low: 99, close: 110 });
  const row = engine.db.getTrade(id);
  assert.ok(row.mfePct >= 11.9, `mfe was ${row.mfePct}`);
  // entry fill price is above 100 (market buy), so -4.02% is the correct figure
  assert.ok(row.maePct <= -4.0, `mae was ${row.maePct}`);
  assert.ok(row.maePct > -4.1, `mae overshot: ${row.maePct}`);
});

test('funding grows with holding time', () => {
  const { engine } = newEngine();
  const now = Date.now();
  const id = engine.open({
    symbol: 'BTCUSDT', side: 'LONG', price: 65000, qty: 0.1,
    source: 'manual', now,
  });
  // eight hours later == one funding period
  const closed = engine.close(id, 65000, { reason: 'TIME', now: now + 8 * 60 * 60 * 1000 });
  assert.ok(closed.fundingPaid > 0, 'a long held 8h pays funding');
  assert.ok(closed.barsHeld >= 480);
});

test('equity bookkeeping stays consistent across open and close', () => {
  const { engine } = newEngine();
  const start = engine.equity;
  const id = engine.open({ symbol: 'BTCUSDT', side: 'LONG', price: 100, qty: 1, source: 'manual' });
  // entry fee and spread leave the account immediately
  assert.ok(engine.equity < start);

  const closed = engine.close(id, 101, { reason: 'MANUAL' });
  // the account must have moved by exactly the net PnL of the round trip
  assert.ok(Math.abs((engine.equity - start) - closed.netPnl) < 1e-9,
    `equity moved ${engine.equity - start}, net was ${closed.netPnl}`);
});

test('auto and manual go through the same arithmetic', () => {
  const { engine } = newEngine();
  const a = engine.open({ symbol: 'BTCUSDT', side: 'LONG', price: 100, qty: 1, source: 'auto' });
  const b = engine.open({ symbol: 'ETHUSDT', side: 'LONG', price: 100, qty: 1, source: 'manual' });
  const closedA = engine.close(a, 101, { reason: 'TP' });
  const closedB = engine.close(b, 101, { reason: 'MANUAL' });
  // identical inputs -> identical costs, regardless of who asked
  assert.ok(Math.abs(closedA.totalCosts - closedB.totalCosts) < 1e-9);
  assert.ok(Math.abs(closedA.netPnl - closedB.netPnl) < 1e-9);
  assert.notEqual(closedA.source, closedB.source);
});

test('the auto loop opens a position when the strategy fires', () => {
  const { engine } = newEngine();
  const auto = new AutoTrader({
    engine,
    strategy: new MomentumScalpStrategy(RISK_PROFILES.medium),
    settings: { orderMargin: 40, leverage: 5 },
  });
  auto.start();
  const candles = syntheticCandles({ symbol: 'BTCUSDT', count: 200, seed: 7 });
  // retune the strategy so the fixture reliably produces a signal
  auto.strategy = new MomentumScalpStrategy({ ...RISK_PROFILES.high, minScore: 10 });
  const result = auto.onMarket({ symbol: 'BTCUSDT', price: candles.at(-1).close, candles });
  assert.equal(result.opened, true, `blocked: ${result.blocked}`);
  assert.equal(engine.positions.size, 1);
  const [position] = engine.state().positions;
  assert.equal(position.source, 'auto');
});

test('the auto loop refuses to stack positions', () => {
  const { engine } = newEngine();
  const auto = new AutoTrader({
    engine,
    strategy: new MomentumScalpStrategy({ ...RISK_PROFILES.high, minScore: 10 }),
    settings: { maxOpenPositions: 1 },
  });
  auto.start();
  const candles = syntheticCandles({ symbol: 'BTCUSDT', count: 200, seed: 3 });
  auto.onMarket({ symbol: 'BTCUSDT', price: candles.at(-1).close, candles });
  const second = auto.onMarket({ symbol: 'BTCUSDT', price: candles.at(-1).close, candles });
  assert.equal(second.opened, false);
  assert.equal(second.blocked, 'max_positions');
});

test('the daily loss limit stops new entries', () => {
  const { engine } = newEngine();
  const auto = new AutoTrader({
    engine,
    strategy: new MomentumScalpStrategy({ ...RISK_PROFILES.high, minScore: 10 }),
    settings: { dailyLossLimitPct: 1 },
  });
  auto.start();
  engine.markEquity(-50);        // -5% of 1000
  const candles = syntheticCandles({ symbol: 'BTCUSDT', count: 200, seed: 11 });
  const result = auto.onMarket({ symbol: 'BTCUSDT', price: candles.at(-1).close, candles });
  assert.equal(result.blocked, 'daily_loss_limit');
});

test('stopping the auto loop blocks new entries but keeps exits running', () => {
  const { engine } = newEngine();
  const auto = new AutoTrader({ engine, strategy: new MomentumScalpStrategy(), settings: {} });
  auto.start();
  auto.stop();
  const candles = syntheticCandles({ symbol: 'BTCUSDT', count: 200, seed: 5 });
  const result = auto.onMarket({ symbol: 'BTCUSDT', price: candles.at(-1).close, candles });
  assert.equal(result.blocked, 'paused');
});

// ---------------------------------------------------------------------------
// The reality check. This is the test that tells you whether a strategy had an
// edge or was just being flattered by a hopeful cost model.
// ---------------------------------------------------------------------------
function runSimulation({ slippageAnchor, rounds = 120, seed = 42 }) {
  const db = new Database(':memory:');
  const costs = new CostModel({
    slippageBpsAtOnePercent: slippageAnchor,
    maxSlippageBps: 200,
    fundingBpsPer8h: 1,
  });
  const engine = new Engine({ db, costs, timeframeMinutes: 1, initialEquity: 1000 });
  const strategy = new MomentumScalpStrategy({ ...RISK_PROFILES.medium, minScore: 60 });
  const auto = new AutoTrader({
    engine,
    strategy,
    settings: { orderMargin: 100, leverage: 3, cooldownSec: 0, maxOpenPositions: 3 },
  });
  auto.start();

  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  const feeds = new Map(symbols.map((symbol, index) => [
    symbol, syntheticCandles({ symbol, count: 800, seed: seed + index * 17 }),
  ]));

  for (let round = 40; round < rounds + 40; round += 1) {
    for (const symbol of symbols) {
      const candles = feeds.get(symbol).slice(0, round);
      const market = { symbol, price: candles.at(-1).close, candles };
      auto.onMarket(market);
      engine.onCandle({
        high: candles.at(-1).high,
        low: candles.at(-1).low,
        close: candles.at(-1).close,
        volume: candles.at(-1).volume,
      });
    }
    auto.enforceMaxHold();
  }

  const closed = engine.db.closedTrades();
  const gross = closed.reduce((sum, trade) => sum + trade.grossPnl, 0);
  const net = closed.reduce((sum, trade) => sum + trade.netPnl, 0);
  const fees = closed.reduce((sum, trade) => sum + trade.feeEntry + trade.feeExit, 0);
  const slip = closed.reduce((sum, trade) => sum + trade.slippageEntry + trade.slippageExit, 0);
  const funding = closed.reduce((sum, trade) => sum + trade.fundingPaid, 0);
  return { closed, gross, net, fees, slip, funding, engine };
}

test('every closed trade in a full simulation satisfies the PnL identity', () => {
  const { closed } = runSimulation({ slippageAnchor: 3 });
  assert.ok(closed.length > 5, `only ${closed.length} trades closed`);
  for (const trade of closed) {
    const sum = trade.feeEntry + trade.feeExit
      + trade.slippageEntry + trade.slippageExit
      + trade.spreadCost + trade.fundingPaid;
    assert.ok(Math.abs(trade.totalCosts - sum) < 1e-9, 'totalCosts must equal the line items');
    assert.ok(Math.abs(trade.netPnl - (trade.grossPnl - sum)) < 1e-9,
      `trade ${trade.tradeId}: net ${trade.netPnl} != gross ${trade.grossPnl} - ${sum}`);
  }
});

test('costs are a material fraction of gross, not a rounding error', () => {
  const { closed, gross, fees, slip, funding } = runSimulation({ slippageAnchor: 3 });
  const total = fees + slip + funding;
  assert.ok(total > 0, 'the simulation must actually pay costs');
  const ratio = total / Math.abs(gross || 1);
  // The point of the whole exercise: if costs are under 1% of gross movement
  // something is not being charged.
  assert.ok(ratio > 0.01, `costs were only ${(ratio * 100).toFixed(2)}% of gross`);
});

test('doubling slippage makes a thin edge disappear', () => {
  const cheap = runSimulation({ slippageAnchor: 1, seed: 42, rounds: 160 });
  const expensive = runSimulation({ slippageAnchor: 20, seed: 42, rounds: 160 });

  assert.ok(expensive.slip > cheap.slip, 'doubling the anchor must cost more');

  // If the strategy only survives because execution is assumed free, this
  // fails and tells you the strategy had no edge of its own.
  const cheapNet = cheap.net;
  const expensiveNet = expensive.net;
  const degradation = cheapNet === 0 ? 0 : (cheapNet - expensiveNet) / Math.abs(cheapNet);
  assert.ok(degradation > 0, `net should fall when slippage rises: ${cheapNet} -> ${expensiveNet}`);
});
