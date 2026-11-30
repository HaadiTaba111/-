/**
 * MomentumScalpStrategy — ported from the user's existing strategy.js.
 *
 * The scoring logic is unchanged on purpose: it is their edge hypothesis, and
 * rewriting it would mean testing two things at once. What changed is the
 * output. The old version returned an `entry` price that already contained a
 * hard-coded slippage percentage, which double-counted against the broker's own
 * slippage. Here the signal reports the raw market price and a stop/target
 * distance; the engine applies execution costs.
 */

export const DEFAULT_PARAMS = Object.freeze({
  minScore: 72,
  minMovePct: 0.18,
  volumeSpikeX: 1.65,
  atrStopMult: 1.25,
  takeProfitR: 1.35,
  cooldownSec: 150,
  maxHoldMinutes: 20,
  orderMargin: 40,
  leverage: 5,
  dailyLossLimitPct: 3,
  maxOpenPositions: 3,
});

export const RISK_PROFILES = Object.freeze({
  low: Object.freeze({
    minScore: 82, minMovePct: 0.25, volumeSpikeX: 2.0, atrStopMult: 1.5,
    takeProfitR: 1.5, cooldownSec: 240, maxHoldMinutes: 15, orderMargin: 20,
    leverage: 3, dailyLossLimitPct: 1.5, maxOpenPositions: 2,
  }),
  medium: Object.freeze({
    minScore: 72, minMovePct: 0.18, volumeSpikeX: 1.65, atrStopMult: 1.25,
    takeProfitR: 1.35, cooldownSec: 150, maxHoldMinutes: 20, orderMargin: 40,
    leverage: 5, dailyLossLimitPct: 3, maxOpenPositions: 3,
  }),
  high: Object.freeze({
    minScore: 65, minMovePct: 0.12, volumeSpikeX: 1.35, atrStopMult: 1.0,
    takeProfitR: 1.1, cooldownSec: 60, maxHoldMinutes: 30, orderMargin: 80,
    leverage: 10, dailyLossLimitPct: 5, maxOpenPositions: 5,
  }),
});

const mean = values => (values.length
  ? values.reduce((sum, value) => sum + value, 0) / values.length
  : 0);

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export class MomentumScalpStrategy {
  constructor(params = RISK_PROFILES.medium) {
    this.p = { ...DEFAULT_PARAMS, ...params };
  }

  atr(candles, length = 14) {
    const ranges = [];
    for (let i = 1; i < candles.length; i += 1) {
      const current = candles[i];
      const previous = candles[i - 1];
      ranges.push(Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close),
      ));
    }
    return mean(ranges.slice(-length));
  }

  /**
   * @param {{symbol:string, price:number, candles:Array}} market
   * @returns signal; `side` is LONG / SHORT / WAIT
   */
  analyze(market) {
    const candles = market.candles;
    if (!Array.isArray(candles) || candles.length < 30) {
      return { symbol: market.symbol, side: 'WAIT', score: 0, why: 'کندل کافی نیست', price: market.price };
    }
    const p = this.p;
    const last = candles.at(-1);
    const previous = candles.at(-2);
    const fourBack = candles.at(-4);
    const price = Number(market.price || last.close);

    const movePct = ((last.close - fourBack.close) / fourBack.close) * 100;
    const oneCandlePct = ((last.close - previous.close) / previous.close) * 100;
    const averageVolume = mean(candles.slice(-28, -1).map(candle => candle.volume));
    const volumeX = last.volume / (averageVolume || last.volume || 1);
    const atr = this.atr(candles);
    const atrPct = (atr / price) * 100;
    const rangeHighs = candles.slice(-24, -2).map(candle => candle.high);
    const rangeLows = candles.slice(-24, -2).map(candle => candle.low);
    const breakoutUp = last.close > Math.max(...rangeHighs);
    const breakoutDown = last.close < Math.min(...rangeLows);
    const bodyPct = (Math.abs(last.close - last.open) / last.open) * 100;
    const recent = candles.slice(-8);
    const trendUp = recent.filter((candle, index, array) => index > 0 && candle.close > array[index - 1].close).length >= 5;
    const trendDown = recent.filter((candle, index, array) => index > 0 && candle.close < array[index - 1].close).length >= 5;

    let longScore = 0;
    let shortScore = 0;
    const reasons = [];
    const minimumMove = Number(p.minMovePct);

    if (movePct >= minimumMove) { longScore += 24; reasons.push(`حرکت ${movePct.toFixed(2)}%`); }
    if (movePct <= -minimumMove) { shortScore += 24; reasons.push(`ریزش ${Math.abs(movePct).toFixed(2)}%`); }
    if (oneCandlePct >= minimumMove / 1.5) longScore += 12;
    if (oneCandlePct <= -minimumMove / 1.5) shortScore += 12;
    if (volumeX >= Number(p.volumeSpikeX)) {
      longScore += 22; shortScore += 22; reasons.push(`حجم ${volumeX.toFixed(2)}x`);
    }
    if (breakoutUp) { longScore += 22; reasons.push('Breakout سقف'); }
    if (breakoutDown) { shortScore += 22; reasons.push('Breakout کف'); }
    if (trendUp) longScore += 10;
    if (trendDown) shortScore += 10;
    if (bodyPct > atrPct * 0.35) {
      if (last.close > last.open) longScore += 10;
      if (last.close < last.open) shortScore += 10;
    }
    if (atrPct < 0.03) {
      longScore -= 20; shortScore -= 20; reasons.push('ATR کم');
    }

    const rawScore = Math.max(longScore, shortScore);
    const score = clamp(Math.round(rawScore), 0, 100);
    const side = score >= Number(p.minScore)
      ? (longScore >= shortScore ? 'LONG' : 'SHORT')
      : 'WAIT';
    const direction = side === 'LONG' ? 1 : side === 'SHORT' ? -1 : 0;
    const stopDistance = Math.max(atr * Number(p.atrStopMult), price * 0.0015);
    // Raw market price: execution costs belong to the engine, not the signal.
    const entry = price;
    const stop = direction ? entry - direction * stopDistance : null;
    const take = direction ? entry + direction * stopDistance * Number(p.takeProfitR) : null;
    const notional = Number(p.orderMargin) * Number(p.leverage);
    const qty = notional / (entry || price);

    return {
      symbol: market.symbol,
      price,
      side,
      score,
      movePct,
      oneCandlePct,
      volX: volumeX,
      atr,
      atrPct,
      why: reasons.join('، ') || 'تأیید کافی ندارد',
      entry,
      stop,
      take,
      qty,
      notional,
      stopDistance,
      candleTs: Number(last.ts || 0),
      snapshot: {
        movePct: Number(movePct.toFixed(4)),
        oneCandlePct: Number(oneCandlePct.toFixed(4)),
        volumeX: Number(volumeX.toFixed(3)),
        atrPct: Number(atrPct.toFixed(4)),
        breakoutUp,
        breakoutDown,
        trendUp,
        trendDown,
      },
    };
  }
}
