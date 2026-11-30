/**
 * CostModel — the single place where a trade gets charged.
 *
 * Why this file exists
 * --------------------
 * The old paper broker charged a round-trip fee and an "entry slippage" that was
 * baked into the signal price. Nothing else. Funding was missing entirely and
 * market vs limit orders cost the same. Every report was therefore optimistic,
 * and the further the truth from the assumption, the worse the gap.
 *
 * Rules encoded here
 * ------------------
 * 1. Nothing opens or closes without passing through entryCost() / exitCost().
 * 2. Every component is returned separately, never as one opaque number, so the
 *    dashboard can show where the money went.
 * 3. netPnl() is the only definition of profit. It is gross minus every cost,
 *    and a test asserts the identity holds for every trade.
 *
 * Units: bp = basis points (1 bp = 0.01%).  Money is in quote currency (USDT).
 */

/** @typedef {{fee:number,slippage:number,spread:number,total:number}} Cost */

export const DEFAULTS = Object.freeze({
  // Taker is the pessimistic default: a market order always pays it.
  takerFeeBps: 5.5,
  makerFeeBps: 2.0,

  // Half-spread crossed on the way in and out. Only charged for market orders,
  // because a limit order that rests on the book earns the spread instead.
  halfSpreadBps: 1.0,

  // "fixed"      -> every order pays slippageFixedBps
  // "volume_aware" -> scales with sqrt(participation), the standard square-root
  //                   market-impact law; zero for limit orders
  slippageModel: 'volume_aware',
  slippageFixedBps: 2.0,
  slippageBpsAtOnePercent: 3.0, // calibration anchor, see computeSlippage()
  maxSlippageBps: 40.0,

  // Funding is paid on notional for perpetuals, every 8 hours.
  fundingBpsPer8h: 1.0,
  fundingIntervalHours: 8,
});

/**
 * The square-root law, calibrated to a single readable anchor.
 *
 * Raw formula: bps = k * sqrt(participation) * 10000.
 * Choosing k to satisfy a real-world anchor is much easier to defend than
 * picking k out of the air:
 *
 *   participation = 1% of candle volume  ->  slippageBpsAtOnePercent
 *
 * Solving for k: k = anchor / (sqrt(0.01) * 10000) = anchor / 100.
 * So participation of 1% gives exactly the anchor, 4% gives twice the anchor,
 * and 0.01% gives a tenth of it. Capped by maxSlippageBps.
 *
 * Why not the naive form with k = 1: that yields 1000 bps at 1% participation,
 * i.e. it saturates the cap immediately and the model silently becomes a
 * constant. A test guards against that regression.
 */
export function computeSlippageBps(participation, settings = DEFAULTS) {
  const model = settings.slippageModel || 'volume_aware';
  if (!(participation > 0)) return 0;
  if (model === 'fixed') return Number(settings.slippageFixedBps) || 0;

  const anchor = Number(settings.slippageBpsAtOnePercent) || 0;
  const bps = anchor * Math.sqrt(participation / 0.01);
  return Math.min(bps, Number(settings.maxSlippageBps) || bps);
}

export class CostModel {
  constructor(settings = {}) {
    this.s = { ...DEFAULTS, ...settings };
    this.validate();
  }

  /** Guard against configuration that would quietly disable the model. */
  validate() {
    const problems = [];
    if (!(this.s.takerFeeBps >= 0)) problems.push('takerFeeBps must be >= 0');
    if (!(this.s.makerFeeBps >= 0)) problems.push('makerFeeBps must be >= 0');
    if (this.s.makerFeeBps > this.s.takerFeeBps) {
      problems.push('makerFeeBps is above takerFeeBps; limit orders would cost more');
    }
    if (!(this.s.slippageBpsAtOnePercent > 0)) {
      problems.push('slippageBpsAtOnePercent must be > 0 (a zero makes slippage a no-op)');
    }
    if (!(this.s.maxSlippageBps > 0)) problems.push('maxSlippageBps must be > 0');
    if (this.s.maxSlippageBps < this.s.slippageBpsAtOnePercent) {
      problems.push('maxSlippageBps is below the calibration anchor; the model saturates at once');
    }
    if (!(this.s.halfSpreadBps >= 0)) problems.push('halfSpreadBps must be >= 0');
    if (problems.length) {
      throw new Error(`CostModel misconfigured: ${problems.join('; ')}`);
    }
  }

  bpsToMoney(bps, notional) {
    return Math.abs(Number(notional)) * (Number(bps) / 10000);
  }

  feeBps(orderType) {
    return String(orderType).toLowerCase() === 'limit'
      ? Number(this.s.makerFeeBps)
      : Number(this.s.takerFeeBps);
  }

  /**
   * One side of a round trip.
   *
   * @param {number} notional      position size in quote currency
   * @param {string} orderType     'market' | 'limit'
   * @param {number} candleVolume  quote volume of a typical candle; 0 disables
   *                               the volume-aware term (treated as 'fixed')
   * @returns {Cost}
   */
  sideCost(notional, orderType = 'market', candleVolume = 0) {
    const size = Math.abs(Number(notional) || 0);
    const isMarket = String(orderType).toLowerCase() !== 'limit';

    const fee = this.bpsToMoney(this.feeBps(orderType), size);

    // A resting limit order does not cross the spread and does not move price.
    let slippageBps = 0;
    let spread = 0;

    if (isMarket) {
      const participation = candleVolume > 0 ? size / candleVolume : 0;
      const model = this.s.slippageModel === 'fixed' ? 'fixed' : 'volume_aware';
      if (model === 'fixed') {
        slippageBps = Number(this.s.slippageFixedBps) || 0;
      } else if (participation > 0) {
        slippageBps = computeSlippageBps(participation, this.s);
      } else {
        // No volume figure available: fall back to the fixed estimate rather
        // than pretending execution is free.
        slippageBps = Number(this.s.slippageFixedBps) || 0;
      }
      spread = this.bpsToMoney(this.s.halfSpreadBps, size);
    }

    const slippage = this.bpsToMoney(slippageBps, size);
    return { fee, slippage, spread, slippageBps, total: fee + slippage + spread };
  }

  entryCost(notional, orderType = 'market', candleVolume = 0) {
    return this.sideCost(notional, orderType, candleVolume);
  }

  exitCost(notional, orderType = 'market', candleVolume = 0) {
    return this.sideCost(notional, orderType, candleVolume);
  }

  /**
   * Funding is charged on notional and is *signed*: a long pays when the rate is
   * positive (the common case in a bull market) and receives when it is
   * negative. We return a cost, so receiving money is a negative cost.
   */
  fundingCost(notional, barsHeld, timeframeMinutes, side = 'LONG', rateBps = null) {
    const rate = rateBps === null ? Number(this.s.fundingBpsPer8h) : Number(rateBps);
    const hours = (Number(barsHeld) * Number(timeframeMinutes)) / 60;
    // rate !== 0 matters: without it a zero rate returns -0, which is truthy-false
    // bug bait in every downstream `if (funding)` check.
    if (!(hours > 0) || rate === 0) return 0;
    const periods = hours / Number(this.s.fundingIntervalHours || 8);
    const magnitude = this.bpsToMoney(rate * periods, notional);
    // Long pays a positive rate; short receives it.
    return String(side).toUpperCase() === 'SHORT' ? -magnitude : magnitude;
  }
}

/**
 * The one true profit identity.
 *
 * grossPnl is price movement only. Everything else is a cost, and costs are
 * added as positive numbers (funding may be negative when it is received).
 */
/**
 * The canonical list of cost line items, in display order.
 *
 * Each entry maps a stable label to the trade-row key. The row uses the database
 * column names (spreadCost, fundingPaid) while older callers say (spread,
 * funding); the alias list keeps both working, because the day those two vocabularies
 * drifted apart the funding column silently stored zero.
 */
export const COST_LINES = Object.freeze([
  { key: 'feeEntry', label: 'Fee entry', aliases: [] },
  { key: 'feeExit', label: 'Fee exit', aliases: [] },
  { key: 'slippageEntry', label: 'Slippage entry', aliases: [] },
  { key: 'slippageExit', label: 'Slippage exit', aliases: [] },
  { key: 'spreadCost', label: 'Spread', aliases: ['spread'] },
  { key: 'fundingPaid', label: 'Funding', aliases: ['funding'] },
]);

function readCost(costs, line) {
  for (const name of [line.key, ...line.aliases]) {
    if (costs[name] !== undefined && costs[name] !== null) return Number(costs[name]) || 0;
  }
  return 0;
}

/** Sum a cost breakdown. Tolerant of both naming conventions. */
export function totalCosts(costs) {
  const c = costs || {};
  return COST_LINES.reduce((sum, line) => sum + readCost(c, line), 0);
}

/** Itemised cost rows, ready for a table or a JSON response. */
export function costBreakdown(costs) {
  const c = costs || {};
  return COST_LINES.map(line => ({ key: line.key, label: line.label, value: readCost(c, line) }));
}

/** grossPnl is price movement on the reference prices; costs are separate. */
export function netPnl(grossPnl, costs) {
  return Number(grossPnl) - totalCosts(costs);
}
