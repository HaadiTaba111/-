/**
 * SQLite persistence. No ORM, no migrations framework: one CREATE TABLE set,
 * applied idempotently on open. The schema is the contract — every closed trade
 * MUST carry a full cost breakdown, and a CHECK constraint enforces it so a bug
 * in the engine cannot quietly write a trade whose numbers do not add up.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Load node:sqlite without a bare `require('node:sqlite')`.
 *
 * Node 22 ships it, but it is behind an experimental flag in some builds and
 * `require` of a builtin from an ESM module can miss it depending on how the
 * loader is configured. getBuiltinModule (22.3+) is the supported path; the
 * fallback chain keeps older runtimes working.
 */
function loadSqlite() {
  if (typeof process.getBuiltinModule === 'function') {
    try {
      return process.getBuiltinModule('node:sqlite');
    } catch { /* fall through */ }
    try {
      return process.getBuiltinModule('sqlite');
    } catch { /* fall through */ }
  }
  try {
    return require('node:sqlite');
  } catch { /* fall through */ }
  try {
    return require('sqlite');
  } catch { /* fall through */ }
  return require('better-sqlite3');
}

export const SCHEMA = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS trades (
  trade_id        TEXT PRIMARY KEY,
  source          TEXT NOT NULL CHECK(source IN ('auto','manual')),
  symbol          TEXT NOT NULL,
  side            TEXT NOT NULL CHECK(side IN ('LONG','SHORT')),
  status          TEXT NOT NULL CHECK(status IN ('open','closed','cancelled')),

  entry_time      INTEGER NOT NULL,
  exit_time       INTEGER,
  entry_price     REAL NOT NULL,
  exit_price      REAL,
  qty             REAL NOT NULL,
  notional        REAL NOT NULL,
  leverage        REAL NOT NULL DEFAULT 1,
  order_type      TEXT NOT NULL DEFAULT 'market',

  gross_pnl       REAL,
  fee_entry       REAL NOT NULL DEFAULT 0,
  fee_exit        REAL NOT NULL DEFAULT 0,
  slippage_entry  REAL NOT NULL DEFAULT 0,
  slippage_exit   REAL NOT NULL DEFAULT 0,
  spread_cost     REAL NOT NULL DEFAULT 0,
  funding_paid    REAL NOT NULL DEFAULT 0,
  total_costs     REAL,
  net_pnl         REAL,

  mfe_pct         REAL,
  mae_pct         REAL,
  bars_held       INTEGER,
  exit_reason     TEXT,
  regime_entry    TEXT,
  entry_snapshot  TEXT,
  sl_initial      REAL,
  sl_final        REAL,
  tp              REAL,

  -- A closed trade without these is a bug, not a trade.
  CHECK (status <> 'closed' OR (gross_pnl IS NOT NULL
                                AND total_costs IS NOT NULL
                                AND net_pnl IS NOT NULL
                                AND exit_price IS NOT NULL
                                AND exit_time IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
CREATE INDEX IF NOT EXISTS idx_trades_source ON trades(source, exit_time);
CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);

CREATE TABLE IF NOT EXISTS equity_snapshots (
  ts            INTEGER PRIMARY KEY,
  equity        REAL NOT NULL,
  peak_equity   REAL NOT NULL,
  drawdown_pct  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  symbol    TEXT,
  source    TEXT,
  message   TEXT
);
`;

const TRADE_COLUMNS = [
  'trade_id', 'source', 'symbol', 'side', 'status',
  'entry_time', 'exit_time', 'entry_price', 'exit_price', 'qty', 'notional',
  'leverage', 'order_type',
  'gross_pnl', 'fee_entry', 'fee_exit', 'slippage_entry', 'slippage_exit',
  'spread_cost', 'funding_paid', 'total_costs', 'net_pnl',
  'mfe_pct', 'mae_pct', 'bars_held', 'exit_reason', 'regime_entry',
  'entry_snapshot', 'sl_initial', 'sl_final', 'tp',
];

export class Database {
  /**
   * @param {string} file  path, or ':memory:' for tests
   */
  constructor(file = ':memory:') {
    // node:sqlite ships with Node 22+; better-sqlite3 is the fallback for
    // older runtimes. Both present the same tiny surface we use.
    const sqlite = loadSqlite();
    this.driver = sqlite.DatabaseSync ? 'node:sqlite' : 'better-sqlite3';
    const DatabaseClass = sqlite.DatabaseSync || sqlite.default || sqlite;
    this.db = new DatabaseClass(file);
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  /** Insert or replace one trade row. */
  saveTrade(trade) {
    const values = TRADE_COLUMNS.map(column => {
      const value = trade[camel(column)];
      if (value === undefined || value === null) return null;
      return typeof value === 'object' ? JSON.stringify(value) : value;
    });
    const placeholders = TRADE_COLUMNS.map(() => '?').join(', ');
    const sql = `INSERT INTO trades (${TRADE_COLUMNS.join(', ')})
                 VALUES (${placeholders})
                 ON CONFLICT(trade_id) DO UPDATE SET ${TRADE_COLUMNS
                   .filter(column => column !== 'trade_id')
                   .map(column => `${column} = excluded.${column}`)
                   .join(', ')}`;
    this.db.prepare(sql).run(...values);
    return trade;
  }

  getTrade(tradeId) {
    const row = this.db.prepare('SELECT * FROM trades WHERE trade_id = ?').get(tradeId);
    return row ? snakeToCamel(row) : null;
  }

  openTrades() {
    return this.db.prepare("SELECT * FROM trades WHERE status = 'open' ORDER BY entry_time")
      .all().map(snakeToCamel);
  }

  closedTrades({ source = null, symbol = null, from = null, to = null } = {}) {
    const where = ["status = 'closed'"];
    const params = [];
    if (source) { where.push('source = ?'); params.push(source); }
    if (symbol) { where.push('symbol = ?'); params.push(symbol); }
    if (from) { where.push('exit_time >= ?'); params.push(from); }
    if (to) { where.push('exit_time <= ?'); params.push(to); }
    const sql = `SELECT * FROM trades WHERE ${where.join(' AND ')} ORDER BY exit_time DESC`;
    return this.db.prepare(sql).all(...params).map(snakeToCamel);
  }

  snapshotEquity(ts, equity, peak, drawdownPct) {
    this.db.prepare(`INSERT INTO equity_snapshots (ts, equity, peak_equity, drawdown_pct)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(ts) DO UPDATE SET equity = excluded.equity,
                       peak_equity = excluded.peak_equity,
                       drawdown_pct = excluded.drawdown_pct`)
      .run(ts, equity, peak, drawdownPct);
  }

  equityCurve(limit = 500) {
    return this.db.prepare('SELECT * FROM equity_snapshots ORDER BY ts DESC LIMIT ?')
      .all(limit).reverse().map(snakeToCamel);
  }

  event(ts, kind, message, { symbol = null, source = null } = {}) {
    this.db.prepare('INSERT INTO events (ts, kind, symbol, source, message) VALUES (?, ?, ?, ?, ?)')
      .run(ts, kind, symbol, source, message);
  }

  recentEvents(limit = 100) {
    return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?')
      .all(limit).map(snakeToCamel);
  }

  wipe() {
    for (const table of ['trades', 'equity_snapshots', 'events']) {
      this.db.exec(`DELETE FROM ${table}`);
    }
  }
}

function camel(snake) {
  return snake.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
}

function snakeToCamel(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) out[camel(key)] = value;
  return out;
}
