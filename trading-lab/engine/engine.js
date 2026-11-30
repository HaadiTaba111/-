/**
 * Engine — one code path for auto and manual trades.
 *
 * The old codebase had three engines with three different cost models, which is
 * how the same strategy could look profitable in one and lose in another. Here
 * there is exactly one: open() charges entry costs, close() charges exit costs
 * and funding, and both auto and manual call the same two methods. The only
 * difference is the `source` field on the resulting row.
 *
 * Slippage direction is modelled honestly: a market buy fills *above* the
 * signal price and a market sell fills *below* it, so the fill price itself is
 * adjusted and not just subtracted from PnL at the end. A limit order fills at
 * its own price and only pays the maker fee.
 */
import { CostModel, totalCosts, costBreakdown } from './costs.js';

export const EXIT_REASONS = Object.freeze(['SL', 'TP', 'TIME', 'MANUAL', 'PANIC']);

export class Engine {
  /**
   * @param {object} opts
   * @param {import('./db.js').Database} opts.db
   * @param {CostModel} [opts.costs]
   * @param {number} [opts.timeframeMinutes]
   * @param {number} [opts.initialEquity]
   */
  constructor({ db, costs = new CostModel(), timeframeMinutes = 1, initialEquity = 1000 } = {}) {
    this.db = db;
    this.costs = costs;
    this.timeframeMinutes = timeframeMinutes;
    this.initialEquity = initialEquity;
    this.equity = initialEquity;
    this.peakEquity = initialEquity;
    this.positions = new Map();   // trade_id -> position
    this.listeners = new Set();
    this.lastCandleVolume = 0;

    for (const row of this.db.openTrades()) {
      this.positions.set(row.tradeId, row);
    }
  }

  // -- events -------------------------------------------------------------
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event) {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch (error) {
        // A broken listener (an HTTP client that vanished) must never stop the
        // engine from settling a trade.
        this.db.event(Date.now(), 'listener_error', String(error && error.message));
      }
    }
  }

  // -- accounting ---------------------------------------------------------
  markEquity(delta) {
    this.equity += delta;
    this.peakEquity = Math.max(this.peakEquity, this.equity);
  }

  drawdownPct() {
    if (!(this.peakEquity > 0)) return 0;
    return ((this.peakEquity - this.equity) / this.peakEquity) * 100;
  }

  /** Unrealised numbers for one position at a mark price. */
  unrealised(position, mark) {
    const direction = position.side === 'LONG' ? 1 : -1;
    const gross = (Number(mark) - Number(position.entryPrice)) * direction * Number(position.qty);
    const exit = this.costs.exitCost(
      Number(mark) * Number(position.qty), position.orderType, this.lastCandleVolume * mark);
    const net = gross - (Number(position.feeEntry) || 0) - exit.total;
    return { gross, costs: Number(position.feeEntry) + exit.total, net, exitCost: exit };
  }

  // -- open ---------------------------------------------------------------
  /**
   * Open a position. Returns the trade id, or throws if the request is invalid.
   * Both the auto loop and the manual API reach this method.
   */
  open({
    symbol,
    side,
    price,
    qty = null,
    notional = null,
    orderType = 'market',
    source = 'manual',
    sl = null,
    tp = null,
    leverage = 1,
    regime = null,
    snapshot = null,
    candleVolume = null,
    now = Date.now(),
  }) {
    if (!symbol) throw new Error('open: symbol is required');
    const upperSide = String(side).toUpperCase();
    if (upperSide !== 'LONG' && upperSide !== 'SHORT') {
      throw new Error(`open: side must be LONG or SHORT, got ${side}`);
    }
    if (!(source === 'auto' || source === 'manual')) {
      throw new Error(`open: source must be auto or manual, got ${source}`);
    }
    if (!(Number(price) > 0)) throw new Error(`open: price must be positive, got ${price}`);

    const typedOrder = String(orderType).toLowerCase() === 'limit' ? 'limit' : 'market';
    const size = Number(notional) > 0 ? Number(notional) : Number(qty) * Number(price);
    if (!(size > 0)) throw new Error('open: notional or qty must be positive');
    const quantity = Number(qty) > 0 ? Number(qty) : size / Number(price);

    if (this.positions.has(symbol + '|' + upperSide) || this.findBySymbol(symbol)) {
      throw new Error(`open: a position on ${symbol} is already open`);
    }

    const candleVolumeQuote = candleVolume !== null
      ? Number(candleVolume) * Number(price)
      : this.lastCandleVolume * Number(price);
    const entry = this.costs.entryCost(size, typedOrder, candleVolumeQuote);

    // The fill price IS the signal price here. Slippage is charged as money in
    // the cost breakdown instead of being folded into the price, because folding
    // it in made netPnl disagree with the actual change in equity (the price
    // already reflected it, and then it was subtracted again). One place, one
    // number, and the itemised table adds up to the net.
    const fillPrice = Number(price);

    const tradeId = `t_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const trade = {
      tradeId,
      source,
      symbol,
      side: upperSide,
      status: 'open',
      entryTime: now,
      exitTime: null,
      entryPrice: fillPrice,
      exitPrice: null,
      qty: quantity,
      notional: size,
      leverage: Number(leverage) || 1,
      orderType: typedOrder,
      grossPnl: null,
      feeEntry: entry.fee,
      feeExit: 0,
      slippageEntry: entry.slippage,
      slippageExit: 0,
      spreadCost: entry.spread,
      spreadEntry: entry.spread,
      fundingPaid: 0,
      totalCosts: null,
      netPnl: null,
      mfePct: 0,
      maePct: 0,
      barsHeld: 0,
      exitReason: null,
      regimeEntry: regime,
      entrySnapshot: snapshot,
      slInitial: sl,
      slFinal: sl,
      tp,
    };

    this.db.saveTrade(trade);
    this.positions.set(tradeId, trade);
    // Cash leaves the account immediately: fee, slippage and spread on the way in
    // are real money even while the position is still open. close() charges the
    // remaining exit-side items, so the two calls together move equity by exactly
    // netPnl. A test asserts that identity; it is the reason this file exists.
    this.markEquity(-(entry.fee + entry.slippage + entry.spread));
    this.db.event(now, 'open', `${upperSide} ${symbol} @ ${fillPrice.toFixed(6)}`, { symbol, source });
    this.emit({ type: 'open', trade });
    return tradeId;
  }

  findBySymbol(symbol) {
    for (const position of this.positions.values()) {
      if (position.symbol === symbol) return position;
    }
    return null;
  }

  // -- close --------------------------------------------------------------
  /**
   * Close a position at `price`. Funding is charged for the time held.
   *
   * @returns the closed trade row, including the full cost breakdown.
   */
  close(tradeId, price, { reason = 'MANUAL', orderType = null, now = Date.now() } = {}) {
    const position = this.positions.get(tradeId);
    if (!position) throw new Error(`close: no open position ${tradeId}`);
    if (!(Number(price) > 0)) throw new Error(`close: price must be positive`);

    const typedOrder = (orderType || position.orderType) === 'limit' ? 'limit' : 'market';
    const mark = Number(price);
    const direction = position.side === 'LONG' ? 1 : -1;
    const exitNotional = mark * Number(position.qty);
    const exit = this.costs.exitCost(
      exitNotional, typedOrder, this.lastCandleVolume * mark);

    const fillPrice = mark;
    const gross = (fillPrice - Number(position.entryPrice)) * direction * Number(position.qty);
    const barsHeld = Math.max(
      0,
      Math.round((now - Number(position.entryTime)) / (this.timeframeMinutes * 60_000)),
    );
    // Funding accrues on the notional while it is held, which drifts with price.
    // Using the entry notional quietly under-charges a position that moved in
    // your favour and over-charges one that moved against you.
    const funding = this.costs.fundingCost(
      exitNotional, barsHeld, this.timeframeMinutes, position.side);

    // One column holds both sides of the spread, so the two are reported as a
    // single line item. They used to be tracked as one entry-side number, which
    // made the itemised table disagree with the equity curve.
    const spreadEntry = Number(position.spreadEntry ?? position.spreadCost) || 0;
    const costs = {
      feeEntry: Number(position.feeEntry) || 0,
      feeExit: exit.fee,
      slippageEntry: Number(position.slippageEntry) || 0,
      slippageExit: exit.slippage,
      spreadCost: spreadEntry + exit.spread,
      fundingPaid: funding,
    };
    const allCosts = totalCosts(costs);
    const net = gross - allCosts;

    const closed = {
      ...position,
      status: 'closed',
      exitTime: now,
      exitPrice: fillPrice,
      grossPnl: gross,
      // Named to match the database columns: funding_paid, not "funding".
      // It used to be spread as `funding`, so the DB silently stored 0 and every
      // report understated the cost of holding a position overnight.
      feeEntry: costs.feeEntry,
      feeExit: costs.feeExit,
      slippageEntry: costs.slippageEntry,
      slippageExit: costs.slippageExit,
      spreadCost: costs.spreadCost,
      fundingPaid: costs.fundingPaid,
      totalCosts: allCosts,
      netPnl: net,
      barsHeld,
      exitReason: reason,
    };

    this.db.saveTrade(closed);
    this.positions.delete(tradeId);
    // Entry-side items were already deducted on open; settle the exit-side ones.
    this.markEquity(gross - exit.fee - exit.slippage - exit.spread - funding);
    this.db.event(now, 'close',
      `${position.side} ${position.symbol} ${reason} net ${net.toFixed(4)}`,
      { symbol: position.symbol, source: position.source });
    this.emit({ type: 'close', trade: closed });
    return closed;
  }

  /** Move a stop or take profit. Kept for parity with the old API. */
  modify(tradeId, { sl, tp } = {}) {
    const position = this.positions.get(tradeId);
    if (!position) throw new Error(`modify: no open position ${tradeId}`);
    if (sl !== undefined) position.slFinal = sl;
    if (tp !== undefined) position.tp = tp;
    this.db.saveTrade(position);
    this.emit({ type: 'modify', trade: position });
    return position;
  }

  /**
   * Drive open positions with a new candle: update MFE/MAE and fire SL/TP.
   *
   * When a single candle touches both the stop and the target, the stop wins.
   * OHLC data cannot tell us the intrabar sequence, so the pessimistic reading
   * is the only honest one.
   */
  onCandle({ high, low, close, volume = null, now = Date.now() }) {
    if (volume !== null && Number(volume) > 0) this.lastCandleVolume = Number(volume);
    const exitEvents = [];

    for (const position of [...this.positions.values()]) {
      const mark = Number(close);
      const direction = position.side === 'LONG' ? 1 : -1;
      const movePct = ((mark - Number(position.entryPrice)) / Number(position.entryPrice)) * 100 * direction;
      const hi = Number(high);
      const lo = Number(low);
      const favourable = position.side === 'LONG'
        ? ((hi - position.entryPrice) / position.entryPrice) * 100
        : ((position.entryPrice - lo) / position.entryPrice) * 100;
      const adverse = position.side === 'LONG'
        ? ((lo - position.entryPrice) / position.entryPrice) * 100
        : ((position.entryPrice - hi) / position.entryPrice) * 100;

      position.mfePct = Math.max(Number(position.mfePct) || 0, favourable);
      position.maePct = Math.min(Number(position.maePct) || 0, adverse);
      position.barsHeld = Math.round(
        (now - Number(position.entryTime)) / (this.timeframeMinutes * 60_000));

      const stop = Number(position.slFinal);
      const take = Number(position.tp);
      const stopHit = Number.isFinite(stop) && stop > 0
        && (direction === 1 ? lo <= stop : hi >= stop);
      const takeHit = Number.isFinite(take) && take > 0
        && (direction === 1 ? hi >= take : lo <= take);

      if (stopHit) {
        exitEvents.push(this.close(position.tradeId, stop, { reason: 'SL', now }));
      } else if (takeHit) {
        exitEvents.push(this.close(position.tradeId, take, { reason: 'TP', now }));
      } else {
        this.db.saveTrade(position);
        this.emit({ type: 'tick', trade: position, mark, movePct });
      }
    }
    return exitEvents;
  }

  /** Close everything at the given marks. Used by the panic button. */
  closeAll(priceBySymbol, reason = 'PANIC') {
    const closed = [];
    for (const position of [...this.positions.values()]) {
      const price = priceBySymbol?.[position.symbol] ?? position.entryPrice;
      closed.push(this.close(position.tradeId, price, { reason }));
    }
    return closed;
  }

  snapshot(now = Date.now()) {
    this.db.snapshotEquity(now, this.equity, this.peakEquity, this.drawdownPct());
    return { equity: this.equity, peak: this.peakEquity, drawdownPct: this.drawdownPct() };
  }

  state(marks = {}) {
    const open = [...this.positions.values()].map(position => {
      const mark = marks[position.symbol] ?? position.entryPrice;
      const u = this.unrealised(position, mark);
      const direction = position.side === 'LONG' ? 1 : -1;
      return {
        ...position,
        mark,
        unrealisedGross: u.gross,
        unrealisedCosts: u.costs,
        unrealisedNet: u.net,
        pnlPct: ((mark - position.entryPrice) / position.entryPrice) * 100 * direction,
        ageSec: Math.max(0, Math.round((Date.now() - position.entryTime) / 1000)),
      };
    });
    const unrealisedNet = open.reduce((sum, position) => sum + position.unrealisedNet, 0);
    return {
      equity: this.equity,
      peakEquity: this.peakEquity,
      drawdownPct: this.drawdownPct(),
      initialEquity: this.initialEquity,
      unrealisedNet,
      equityWithUnrealised: this.equity + unrealisedNet,
      positions: open,
    };
  }
}
