/**
 * AutoTrader — the loop that turns signals into paper positions.
 *
 * Deliberately tiny. Every decision it makes is either "ask the strategy" or
 * "ask the engine"; there is no PnL arithmetic here at all. That is the whole
 * point of the rewrite: the place that decides and the place that accounts are
 * different objects, so they cannot drift apart.
 *
 * Guards, in the order they are checked:
 *   paused            -> the user pressed STOP
 *   daily loss limit  -> stop digging once the day is bad
 *   max positions     -> no more than N concurrent symbols
 *   cooldown          -> don't re-enter the same symbol immediately
 *   one per symbol     -> never two positions on BTCUSDT
 */
export class AutoTrader {
  constructor({ engine, strategy, settings = {}, now = () => Date.now() }) {
    this.engine = engine;
    this.strategy = strategy;
    this.s = {
      maxOpenPositions: 3,
      cooldownSec: 150,
      maxHoldMinutes: 20,
      dailyLossLimitPct: 3,
      orderMargin: 40,
      leverage: 5,
      orderType: 'market',
      ...settings,
    };
    this.now = now;
    this.running = false;
    this.lastEntryAt = new Map();
    this.dayKey = new Date(this.now()).toDateString();
    this.dayStartEquity = engine.equity;
    this.lastSignals = new Map();
    this.stats = { scans: 0, signals: 0, opened: 0, blocked: {} };
  }

  start() {
    this.running = true;
    this.dayStartEquity = this.engine.equity;
    this.dayKey = new Date(this.now()).toDateString();
    this.engine.db.event(this.now(), 'auto', 'started');
    return this.status();
  }

  stop() {
    this.running = false;
    this.engine.db.event(this.now(), 'auto', 'stopped');
    return this.status();
  }

  update(settings = {}) {
    Object.assign(this.s, settings);
    return this.status();
  }

  status() {
    return {
      running: this.running,
      settings: { ...this.s },
      dayStartEquity: this.dayStartEquity,
      dailyPnlPct: this.dailyPnlPct(),
      stats: { ...this.stats },
      lastSignals: [...this.lastSignals.values()],
    };
  }

  dailyPnlPct() {
    if (!(this.dayStartEquity > 0)) return 0;
    return ((this.engine.equity - this.dayStartEquity) / this.dayStartEquity) * 100;
  }

  rollDay(now = this.now()) {
    const today = new Date(now).toDateString();
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.dayStartEquity = this.engine.equity;
      this.lastEntryAt.clear();
    }
  }

  dailyLossExceeded() {
    return -this.dailyPnlPct() >= Number(this.s.dailyLossLimitPct);
  }

  blockedReason(signal, now = this.now()) {
    if (!this.running) return 'paused';
    if (!signal || signal.side === 'WAIT') return 'no_signal';
    if (this.dailyLossExceeded()) return 'daily_loss_limit';
    if (this.engine.positions.size >= Number(this.s.maxOpenPositions)) return 'max_positions';
    if (this.engine.findBySymbol(signal.symbol)) return 'already_open';
    const cooldownMs = Number(this.s.cooldownSec) * 1000;
    const last = this.lastEntryAt.get(signal.symbol) || 0;
    if (now - last < cooldownMs) return 'cooldown';
    return null;
  }

  /**
   * One tick of a single symbol. Returns what happened, for logging/tests.
   *
   * `market.now` lets a replay drive the simulation clock; without it a fast
   * replay measures cooldowns and holding time against the wall clock and the
   * two disagree wildly.
   */
  onMarket(market) {
    const now = market.now ?? this.now();
    this.rollDay(now);
    const signal = this.strategy.analyze(market);
    this.lastSignals.set(market.symbol, {
      symbol: market.symbol,
      side: signal.side,
      score: signal.score,
      why: signal.why,
      price: signal.price,
      ts: now,
    });
    this.stats.scans += 1;
    if (signal.side !== 'WAIT') this.stats.signals += 1;

    const blocked = this.blockedReason(signal, now);
    if (blocked) {
      if (blocked !== 'paused' && blocked !== 'no_signal') {
        this.stats.blocked[blocked] = (this.stats.blocked[blocked] || 0) + 1;
      }
      return { opened: false, blocked, signal };
    }

    const notional = Number(this.s.orderMargin) * Number(this.s.leverage);
    const qty = notional / signal.entry;
    const tradeId = this.engine.open({
      symbol: signal.symbol,
      side: signal.side,
      price: signal.entry,
      qty,
      notional,
      orderType: this.s.orderType,
      source: 'auto',
      sl: signal.stop,
      tp: signal.take,
      leverage: Number(this.s.leverage),
      snapshot: { ...signal.snapshot, score: signal.score, why: signal.why },
      candleVolume: market.candles?.at(-1)?.volume ?? null,
      now,
    });
    this.lastEntryAt.set(signal.symbol, now);
    this.stats.opened += 1;
    return { opened: true, blocked: null, tradeId, signal };
  }

  /**
   * Time-based exits. Price-based exits (SL/TP) live in engine.onCandle because
   * they need the candle high/low, not just the last price.
   */
  enforceMaxHold(now = this.now()) {
    const limitMs = Number(this.s.maxHoldMinutes) * 60_000;
    if (!(limitMs > 0)) return [];
    const closed = [];
    for (const position of [...this.engine.positions.values()]) {
      if (position.source !== 'auto') continue;
      if (now - Number(position.entryTime) < limitMs) continue;
      const mark = this.lastSignals.get(position.symbol)?.price ?? position.entryPrice;
      closed.push(this.engine.close(position.tradeId, mark, { reason: 'TIME', now }));
    }
    return closed;
  }
}
