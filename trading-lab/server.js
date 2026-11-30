/**
 * HTTP API — plain node:http, no Express, no build step.
 *
 * Endpoints:
 *   GET  /api/health
 *   GET  /api/state
 *   GET  /api/trades?source=auto|manual&limit=200
 *   GET  /api/trades/:id            full drill-down for one trade
 *   GET  /api/equity
 *   GET  /api/metrics?source=all|auto|manual
 *   POST /api/trade/open
 *   POST /api/trade/close
 *   POST /api/trade/modify
 *   POST /api/auto/start | /api/auto/stop | /api/auto/params
 *   POST /api/account/reset
 *   POST /api/panic
 *   WS   /ws                        live ticks
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const ROOT = normalize(fileURLToPath(new URL('.', import.meta.url))).replace(new RegExp(`${sep}$`), '');
const PUBLIC = join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function send(res, status, body, extra = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...extra,
  });
  res.end(payload);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limit) { req.destroy(); reject(new Error('body too large')); }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (error) { reject(new Error(`invalid JSON: ${error.message}`)); }
    });
    req.on('error', reject);
  });
}

/**
 * Aggregate metrics for a set of closed trades.
 *
 * Every number here is derived from netPnl, never from gross. Win rate computed
 * on gross PnL is the classic way a paper account flatters itself.
 */
export function computeMetrics(trades) {
  const closed = trades.filter(trade => trade.status === 'closed');
  const count = closed.length;
  const net = closed.reduce((sum, trade) => sum + Number(trade.netPnl), 0);
  const gross = closed.reduce((sum, trade) => sum + Number(trade.grossPnl), 0);
  const item = key => closed.reduce((sum, trade) => sum + Number(trade[key] || 0), 0);

  const wins = closed.filter(trade => Number(trade.netPnl) > 0);
  const losses = closed.filter(trade => Number(trade.netPnl) < 0);
  const grossProfit = wins.reduce((sum, trade) => sum + Number(trade.netPnl), 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + Number(trade.netPnl), 0));

  // equity curve and drawdown on the net series
  let curve = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const trade of [...closed].sort((a, b) => a.exitTime - b.exitTime)) {
    curve += Number(trade.netPnl);
    peak = Math.max(peak, curve);
    maxDrawdown = Math.max(maxDrawdown, peak - curve);
  }

  const returns = closed.map(trade => Number(trade.netPnl));
  const meanReturn = count ? net / count : 0;
  const variance = count > 1
    ? returns.reduce((sum, value) => sum + (value - meanReturn) ** 2, 0) / (count - 1)
    : 0;
  const stdDev = Math.sqrt(variance);

  return {
    count,
    wins: wins.length,
    losses: losses.length,
    winRate: count ? (wins.length / count) * 100 : null,
    grossPnl: gross,
    netPnl: net,
    fees: item('feeEntry') + item('feeExit'),
    slippage: item('slippageEntry') + item('slippageExit'),
    spread: item('spreadCost'),
    funding: item('fundingPaid'),
    totalCosts: item('totalCosts'),
    costShare: gross !== 0 ? Math.abs(item('totalCosts') / gross) * 100 : null,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0),
    expectancy: count ? net / count : null,
    averageWin: wins.length ? grossProfit / wins.length : null,
    averageLoss: losses.length ? grossLoss / losses.length : null,
    maxDrawdown,
    sharpe: stdDev > 0 ? (meanReturn / stdDev) * Math.sqrt(Math.max(1, count)) : null,
  };
}

export function createServer({ engine, auto, db, feed }) {
  const clients = new Set();

  engine.on((event) => {
    const payload = JSON.stringify({ type: event.type, data: summariseEvent(event) });
    for (const client of clients) {
      try { client.write(`data: ${payload}\n\n`); } catch { clients.delete(client); }
    }
  });

  function summariseEvent(event) {
    if (event.type === 'tick') {
      return {
        tradeId: event.trade.tradeId,
        symbol: event.trade.symbol,
        mark: event.mark,
        movePct: event.movePct,
      };
    }
    return { trade: event.trade };
  }

  async function handler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
      });
      return res.end();
    }

    try {
      if (path === '/api/health') {
        return send(res, 200, {
          ok: true,
          mode: 'paper',
          feed: feed.describe(),
          auto: auto.running,
          positions: engine.positions.size,
        });
      }

      if (path === '/api/state') {
        return send(res, 200, {
          ...engine.state(feed.marks()),
          auto: auto.status(),
          feed: feed.describe(),
        });
      }

      if (path === '/api/trades') {
        const source = url.searchParams.get('source');
        const limit = Number(url.searchParams.get('limit') || 200);
        const rows = db.closedTrades({
          source: source && source !== 'all' ? source : null,
        }).slice(0, limit);
        return send(res, 200, { trades: rows });
      }

      if (path.startsWith('/api/trades/')) {
        const id = decodeURIComponent(path.slice('/api/trades/'.length));
        const trade = db.getTrade(id);
        if (!trade) return send(res, 404, { error: `no trade ${id}` });
        return send(res, 200, { trade });
      }

      if (path === '/api/equity') {
        return send(res, 200, { curve: db.equityCurve(600) });
      }

      if (path === '/api/metrics') {
        const source = url.searchParams.get('source') || 'all';
        const rows = db.closedTrades({ source: source === 'all' ? null : source });
        return send(res, 200, {
          source,
          ...computeMetrics(rows),
          all: computeMetrics(db.closedTrades()),
          auto: computeMetrics(db.closedTrades({ source: 'auto' })),
          manual: computeMetrics(db.closedTrades({ source: 'manual' })),
        });
      }

      if (path === '/api/trade/open' && req.method === 'POST') {
        const body = await readBody(req);
        const price = Number(body.price) || feed.price(body.symbol);
        if (!(price > 0)) throw new Error(`no price for ${body.symbol}; waiting for a candle`);
        const tradeId = engine.open({
          symbol: String(body.symbol || '').toUpperCase(),
          side: body.side,
          price,
          qty: body.qty ? Number(body.qty) : null,
          notional: body.notional ? Number(body.notional) : null,
          orderType: body.orderType || 'market',
          source: 'manual',
          sl: body.sl === undefined || body.sl === null || body.sl === '' ? null : Number(body.sl),
          tp: body.tp === undefined || body.tp === null || body.tp === '' ? null : Number(body.tp),
          leverage: Number(body.leverage) || 1,
          candleVolume: feed.candleVolume(body.symbol),
        });
        return send(res, 201, { tradeId, trade: db.getTrade(tradeId) });
      }

      if (path === '/api/trade/close' && req.method === 'POST') {
        const body = await readBody(req);
        const tradeId = String(body.tradeId || '');
        const position = engine.positions.get(tradeId);
        if (!position) return send(res, 404, { error: `no open position ${tradeId}` });
        const price = Number(body.price) || feed.price(position.symbol) || position.entryPrice;
        const closed = engine.close(tradeId, price, {
          reason: body.reason || 'MANUAL',
          orderType: body.orderType || null,
        });
        return send(res, 200, { trade: closed, breakdown: computeBreakdown(closed) });
      }

      if (path === '/api/trade/modify' && req.method === 'POST') {
        const body = await readBody(req);
        const trade = engine.modify(String(body.tradeId || ''), { sl: body.sl, tp: body.tp });
        return send(res, 200, { trade });
      }

      if (path === '/api/auto/start' && req.method === 'POST') {
        return send(res, 200, auto.start());
      }
      if (path === '/api/auto/stop' && req.method === 'POST') {
        return send(res, 200, auto.stop());
      }
      if (path === '/api/auto/params' && req.method === 'POST') {
        const body = await readBody(req);
        const numeric = {};
        for (const key of ['maxOpenPositions', 'cooldownSec', 'maxHoldMinutes',
          'dailyLossLimitPct', 'orderMargin', 'leverage']) {
          if (body[key] !== undefined) numeric[key] = Number(body[key]);
        }
        if (body.orderType) numeric.orderType = String(body.orderType);
        return send(res, 200, auto.update(numeric));
      }

      if (path === '/api/panic' && req.method === 'POST') {
        const closed = engine.closeAll(feed.marks(), 'PANIC');
        auto.stop();
        db.event(Date.now(), 'panic', `closed ${closed.length} positions`);
        return send(res, 200, { closed: closed.length, auto: auto.status() });
      }

      if (path === '/api/account/reset' && req.method === 'POST') {
        db.wipe();
        engine.positions.clear();
        engine.equity = engine.initialEquity;
        engine.peakEquity = engine.initialEquity;
        auto.lastEntryAt.clear();
        auto.dayStartEquity = engine.equity;
        return send(res, 200, { ok: true, equity: engine.equity });
      }

      return send(res, 404, { error: 'no such endpoint' });
    } catch (error) {
      return send(res, 400, { error: String(error && error.message || error) });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/ws') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(': connected\n\n');
      clients.add(res);
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* closed */ }
      }, 15000);
      req.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
      return undefined;
    }

    if (url.pathname.startsWith('/api/')) return handler(req, res);
    return serveStatic(url, res);
  });

  async function serveStatic(url, res) {
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad url' }); }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = normalize(join(PUBLIC, relative));
    if (file !== PUBLIC && !file.startsWith(`${PUBLIC}${sep}`)) {
      return send(res, 403, { error: 'forbidden' });
    }
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new Error('not a file');
      const data = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'access-control-allow-origin': '*',
      });
      return res.end(data);
    } catch {
      return send(res, 404, { error: 'not found' });
    }
  }

  return {
    server,
    listen(port, host = '0.0.0.0') {
      return new Promise(resolve => server.listen(port, host, () => resolve(server.address())));
    },
    broadcast(event) {
      const payload = JSON.stringify(event);
      for (const client of clients) {
        try { client.write(`data: ${payload}\n\n`); } catch { clients.delete(client); }
      }
    },
    close() {
      for (const client of clients) { try { client.end(); } catch { /* already gone */ } }
      clients.clear();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

export function computeBreakdown(trade) {
  return [
    { label: 'Gross PnL', value: Number(trade.grossPnl) || 0, kind: 'gross' },
    { label: 'Fee entry', value: -(Number(trade.feeEntry) || 0) },
    { label: 'Fee exit', value: -(Number(trade.feeExit) || 0) },
    { label: 'Slippage entry', value: -(Number(trade.slippageEntry) || 0) },
    { label: 'Slippage exit', value: -(Number(trade.slippageExit) || 0) },
    { label: 'Spread', value: -(Number(trade.spreadCost) || 0) },
    { label: 'Funding', value: -(Number(trade.fundingPaid) || 0) },
    { label: 'Net PnL', value: Number(trade.netPnl) || 0, kind: 'net' },
  ];
}
