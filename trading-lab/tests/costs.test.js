/**
 * The cost model tests. These are the ones that matter: everything else in the
 * project is a way of displaying the numbers produced here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CostModel, DEFAULTS, computeSlippageBps, netPnl, totalCosts,
} from '../engine/costs.js';

test('maker fee is cheaper than taker fee', () => {
  const model = new CostModel();
  const taker = model.entryCost(1000, 'market');
  const maker = model.entryCost(1000, 'limit');
  assert.ok(maker.fee < taker.fee, `${maker.fee} should be < ${taker.fee}`);
});

test('a limit order pays no slippage and no spread', () => {
  const model = new CostModel();
  const cost = model.entryCost(1000, 'limit', 1_000_000);
  assert.equal(cost.slippage, 0);
  assert.equal(cost.spread, 0);
  assert.ok(cost.fee > 0);
});

test('slippage tends to zero as order size tends to zero', () => {
  const model = new CostModel();
  const tiny = model.entryCost(1, 'market', 10_000_000).slippage;
  const small = model.entryCost(100, 'market', 10_000_000).slippage;
  assert.ok(tiny < small);
  assert.ok(tiny / 1 < small / 100, 'per-dollar cost must shrink for smaller orders');
});

test('slippage rises with order size and is capped', () => {
  const model = new CostModel({ maxSlippageBps: 40 });
  const small = model.entryCost(1_000, 'market', 1_000_000);
  const large = model.entryCost(200_000, 'market', 1_000_000);
  assert.ok(large.slippageBps > small.slippageBps);

  const absurd = model.entryCost(900_000_000, 'market', 1_000_000);
  assert.equal(absurd.slippageBps, 40, 'must clamp at maxSlippageBps');
});

test('slippage is calibrated: 1% of candle volume gives the anchor', () => {
  // This is the regression guard for the naive sqrt() form, which produced
  // 1000 bps at 1% participation and therefore always hit the cap.
  const model = new CostModel({ slippageBpsAtOnePercent: 3 });
  const cost = model.entryCost(10_000, 'market', 1_000_000);   // 1% participation
  assert.equal(cost.slippageBps, 3);
});

test('the model is never silently a constant', () => {
  // Tenfold participation must not already be at the cap.
  const model = new CostModel({ slippageBpsAtOnePercent: 3, maxSlippageBps: 40 });
  const atOne = model.entryCost(10_000, 'market', 1_000_000).slippageBps;
  const atTen = model.entryCost(100_000, 'market', 1_000_000).slippageBps;
  assert.ok(atTen > atOne, 'slippage must still respond at 10% participation');
  assert.ok(atTen < 40, 'and must not have saturated yet');
  // sqrt(10) ~ 3.16 -> about 9.5 bps
  assert.ok(Math.abs(atTen - 3 * Math.sqrt(10)) < 0.01);
});

test('total is exactly the sum of its parts', () => {
  const model = new CostModel();
  const cost = model.entryCost(5000, 'market', 400_000);
  assert.equal(cost.total, cost.fee + cost.slippage + cost.spread);
});

test('netPnl is gross minus every cost, always', () => {
  const costs = {
    feeEntry: 2.75, feeExit: 2.75, slippageEntry: 1.5,
    slippageExit: 1.5, spread: 1.0, funding: 0.4,
  };
  const gross = 12.0;
  assert.ok(Math.abs(netPnl(gross, costs) - (12 - 9.9)) < 1e-9);
  assert.ok(Math.abs(totalCosts(costs) - 9.9) < 1e-9);
});

test('funding is signed: a long pays a positive rate, a short receives it', () => {
  const model = new CostModel({ fundingBpsPer8h: 1 });
  const long = model.fundingCost(10_000, 480, 1, 'LONG');     // 8 hours
  const short = model.fundingCost(10_000, 480, 1, 'SHORT');
  assert.ok(long > 0);
  assert.equal(short, -long);
  // 1 bp of 10,000 = 1 unit, one 8h period
  assert.ok(Math.abs(long - 1) < 1e-9);
});

test('funding scales with holding time', () => {
  const model = new CostModel({ fundingBpsPer8h: 4 });
  const one = model.fundingCost(10_000, 480, 1, 'LONG');
  const three = model.fundingCost(10_000, 1440, 1, 'LONG');
  assert.ok(Math.abs(three - one * 3) < 1e-9);
});

test('zero holding time means zero funding', () => {
  const model = new CostModel();
  assert.equal(model.fundingCost(10_000, 0, 1, 'LONG'), 0);
});

test('a missing candle volume falls back to the fixed estimate, not zero', () => {
  const model = new CostModel({ slippageFixedBps: 2 });
  const cost = model.entryCost(1000, 'market', 0);
  assert.ok(cost.slippage > 0, 'slippage must not silently vanish without volume');
  assert.equal(cost.slippageBps, 2);
});

test('misconfiguration is rejected instead of producing quiet nonsense', () => {
  assert.throws(() => new CostModel({ makerFeeBps: 10, takerFeeBps: 5 }), /makerFeeBps is above/);
  assert.throws(() => new CostModel({ slippageBpsAtOnePercent: 0 }), /no-op/);
  assert.throws(() => new CostModel({ maxSlippageBps: 1, slippageBpsAtOnePercent: 5 }), /saturates/);
  assert.throws(() => new CostModel({ takerFeeBps: -1 }), /takerFeeBps/);
});

test('defaults are sane', () => {
  assert.ok(DEFAULTS.takerFeeBps > DEFAULTS.makerFeeBps);
  assert.ok(DEFAULTS.maxSlippageBps > DEFAULTS.slippageBpsAtOnePercent);
  assert.equal(computeSlippageBps(0), 0);
});
