/**
 * Dashboard. Vanilla JS, no framework, no build step.
 *
 * Everything on screen comes from /api and from the live stream. There is no
 * client-side PnL arithmetic: if a number looks wrong, the bug is on the server
 * where it can be tested, not here.
 */

const $ = selector => document.querySelector(selector);
const fmt = (value, digits = 2) => (value === null || value === undefined || !Number.isFinite(Number(value)))
  ? '—'
  : Number(value).toFixed(digits);
const money = value => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;
};
const cls = value => (Number(value) > 0 ? 'pos' : Number(value) < 0 ? 'neg' : '');
const time = ts => new Date(Number(ts)).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });

let feedSymbols = [];
let state = null;
let metrics = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

// ---------------------------------------------------------------------------
// charts — tiny canvas helpers, enough for what is shown here
// ---------------------------------------------------------------------------
function setupCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = Number(canvas.getAttribute('height')) || 120;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

function drawEquity(curve) {
  const { ctx, width, height } = setupCanvas($('#equityChart'));
  if (!curve.length) {
    ctx.fillStyle = '#8b949e';
    ctx.font = '12px system-ui';
    ctx.fillText('در انتظار معامله…', 10, height / 2);
    return;
  }
  const values = curve.map(point => Number(point.equity));
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.max(1, max * 0.001);
  const x = index => (index / Math.max(1, curve.length - 1)) * (width - 2) + 1;
  const y = value => height - 6 - ((value - min) / span) * (height - 16);

  ctx.strokeStyle = '#30363d';
  ctx.beginPath();
  for (let index = 0; index <= 3; index += 1) {
    const line = 6 + (index / 3) * (height - 16);
    ctx.moveTo(1, line); ctx.lineTo(width - 1, line);
  }
  ctx.stroke();

  const rising = values.at(-1) >= values[0];
  ctx.strokeStyle = rising ? '#3fb950' : '#f85149';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  values.forEach((value, index) => {
    const px = x(index);
    const py = y(value);
    if (index === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.stroke();

  ctx.fillStyle = '#8b949e';
  ctx.font = '10px system-ui';
  ctx.fillText(fmt(min), 3, height - 3);
  ctx.fillText(fmt(max), 3, 11);
}

function drawCostPie(parts) {
  const { ctx, width, height } = setupCanvas($('#costChart'));
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  if (!(total > 0)) {
    ctx.fillStyle = '#8b949e';
    ctx.font = '12px system-ui';
    ctx.fillText('هنوز هزینه‌ای ثبت نشده', 10, height / 2);
    return;
  }
  // horizontal stacked bar reads better than a pie on a phone
  let cursor = 0;
  for (const part of parts) {
    const width2 = (part.value / total) * width;
    ctx.fillStyle = part.color;
    ctx.fillRect(cursor, 10, Math.max(0, width2 - 1), height - 30);
    if (width2 > 46) {
      ctx.fillStyle = '#0d1117';
      ctx.font = '10px system-ui';
      ctx.fillText(`${Math.round((part.value / total) * 100)}%`, cursor + 4, height - 26);
    }
    cursor += width2;
  }
  ctx.fillStyle = '#8b949e';
  ctx.font = '11px system-ui';
  ctx.fillText(`کل هزینه ${fmt(total)} USDT`, 2, height - 4);
}

function drawTradeBars(trades) {
  const { ctx, width, height } = setupCanvas($('#tradeBars'));
  if (!trades.length) {
    ctx.fillStyle = '#8b949e';
    ctx.font = '12px system-ui';
    ctx.fillText('در انتظار اولین معاملهٔ بسته‌شده…', 10, height / 2);
    return;
  }
  const shown = trades.slice(0, 60).reverse();
  const nets = shown.map(trade => Number(trade.netPnl));
  const maxAbs = Math.max(...nets.map(Math.abs), 0.01);
  const zero = height / 2;
  const barWidth = width / shown.length;
  const scale = (height / 2 - 10) / maxAbs;

  ctx.strokeStyle = '#30363d';
  ctx.beginPath(); ctx.moveTo(0, zero); ctx.lineTo(width, zero); ctx.stroke();

  shown.forEach((trade, index) => {
    const net = Number(trade.netPnl);
    const gross = Number(trade.grossPnl);
    const px = index * barWidth;
    // gross first (lighter), then net on top: the visible stub is the cost
    ctx.fillStyle = gross >= 0 ? '#1f6f33' : '#8b2f2f';
    const grossHeight = Math.min(Math.abs(gross) * scale, height / 2 - 8);
    ctx.fillRect(px + 1, gross >= 0 ? zero - grossHeight : zero, barWidth - 2, grossHeight);

    ctx.fillStyle = net >= 0 ? '#3fb950' : '#f85149';
    const netHeight = Math.abs(net) * scale;
    ctx.fillRect(px + 1, net >= 0 ? zero - netHeight : zero, barWidth - 2, Math.min(netHeight, height / 2 - 8));
  });

  ctx.fillStyle = '#8b949e';
  ctx.font = '10px system-ui';
  ctx.fillText(`آخرین ${shown.length} معامله`, 2, height - 3);
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------
function renderBadges() {
  if (!state) return;
  const feed = state.feed || {};
  $('#feedBadge').textContent = `${feed.kind || '?'} ${feed.speed ? `x${feed.speed}` : ''}`;
  $('#feedBadge').className = 'badge live';

  const auto = state.auto || {};
  $('#autoBadge').textContent = auto.running ? 'AUTO ●' : 'AUTO ○';
  $('#autoBadge').className = `badge ${auto.running ? 'live' : 'off'}`;

  $('#autoHint').textContent = auto.running
    ? `در حال اجرا · ${auto.stats?.opened || 0} ورود · سود امروز ${fmt(auto.dailyPnlPct)}%`
    : `متوقف · ${auto.stats?.opened || 0} ورود تا الان`;
}

function renderStats() {
  if (!state || !metrics) return;
  const rows = [
    ['Equity', fmt(state.equity), cls(state.equity - state.initialEquity)],
    ['با احتساب باز', fmt(state.equityWithUnrealised), cls(state.equityWithUnrealised - state.initialEquity)],
    ['Gross', fmt(metrics.grossPnl), cls(metrics.grossPnl)],
    ['Net', fmt(metrics.netPnl), cls(metrics.netPnl)],
    ['هزینه کل', fmt(metrics.totalCosts), 'neg'],
    ['Win rate', metrics.winRate === null ? '—' : `${fmt(metrics.winRate, 1)}%`, ''],
    ['PF', metrics.profitFactor === Infinity ? '∞' : fmt(metrics.profitFactor), ''],
    ['Drawdown', fmt(metrics.maxDrawdown), 'neg'],
    ['معاملات', metrics.count, ''],
  ];
  $('#stats').innerHTML = rows.map(([key, value, klass]) =>
    `<div class="stat"><div class="k">${key}</div><div class="v ${klass}">${value}</div></div>`).join('');
}

function renderCostTable() {
  if (!metrics) return;
  const parts = [
    ['کارمزد', metrics.fees, 'fee'],
    ['Slippage', metrics.slippage, 'slip'],
    ['Spread', metrics.spread, 'spread'],
    ['Funding', metrics.funding, 'funding'],
  ];
  $('#costTable').innerHTML = `
    <tr><th></th><th>مبلغ</th><th>سهم</th></tr>
    ${parts.map(([name, value]) => {
      const share = metrics.totalCosts > 0 ? (value / metrics.totalCosts) * 100 : 0;
      return `<tr><td>${name}</td><td>${fmt(value)}</td>
        <td><div class="bar-track"><div class="bar-fill" style="width:${share}%;background:${
          name === 'کارمزد' ? '#f0883e' : name === 'Slippage' ? '#58a6ff' : name === 'Spread' ? '#bc8cff' : '#39c5cf'
        }"></div></div></td></tr>`;
    }).join('')}
    <tr><td><b>جمع</b></td><td><b>${fmt(metrics.totalCosts)}</b></td><td></td></tr>`;
}

function renderCompare() {
  if (!metrics) return;
  const rows = [
    ['معاملات', metrics.auto.count, metrics.manual.count],
    ['Net PnL', fmt(metrics.auto.netPnl), fmt(metrics.manual.netPnl)],
    ['Win rate', metrics.auto.winRate === null ? '—' : `${fmt(metrics.auto.winRate, 0)}%`,
      metrics.manual.winRate === null ? '—' : `${fmt(metrics.manual.winRate, 0)}%`],
    ['هزینه', fmt(metrics.auto.totalCosts), fmt(metrics.manual.totalCosts)],
    ['PF', fmt(metrics.auto.profitFactor), fmt(metrics.manual.profitFactor)],
  ];
  $('#compareTable').innerHTML = `
    <tr><th></th><th>اتو</th><th>دستی</th></tr>
    ${rows.map(([name, auto, manual]) => `<tr><td>${name}</td><td>${auto}</td><td>${manual}</td></tr>`).join('')}`;
}

function renderPositions() {
  if (!state) return;
  const positions = state.positions || [];
  $('#posCount').textContent = positions.length ? `(${positions.length})` : '';
  $('#posEmpty').style.display = positions.length ? 'none' : 'block';
  $('#posTable tbody').innerHTML = positions.map(position => `
    <tr data-id="${position.tradeId}">
      <td>${position.symbol}</td>
      <td class="${position.side === 'LONG' ? 'pos' : 'neg'}">${position.side}</td>
      <td>${fmt(position.entryPrice, 4)}</td>
      <td>${fmt(position.mark, 4)}</td>
      <td class="${cls(position.unrealisedGross)}">${money(position.unrealisedGross)}</td>
      <td class="neg">${money(-position.unrealisedCosts)}</td>
      <td class="${cls(position.unrealisedNet)}">${money(position.unrealisedNet)}</td>
      <td>${position.source === 'auto' ? '🤖' : '✋'}</td>
      <td>${Math.round(position.ageSec / 60)}m</td>
      <td><button class="ghost" data-close="${position.tradeId}">بستن</button></td>
    </tr>`).join('');
}

function renderHistory(trades) {
  $('#histEmpty').style.display = trades.length ? 'none' : 'block';
  $('#histTable tbody').innerHTML = trades.map(trade => `
    <tr data-id="${trade.tradeId}">
      <td>${time(trade.exitTime)}</td>
      <td>${trade.symbol}</td>
      <td class="${trade.side === 'LONG' ? 'pos' : 'neg'}">${trade.side[0]}</td>
      <td class="${cls(trade.netPnl)}">${money(trade.netPnl)}</td>
      <td>${trade.exitReason || ''}</td>
      <td>${trade.source === 'auto' ? '🤖' : '✋'}</td>
    </tr>`).join('');
}

// ---------------------------------------------------------------------------
// drill-down
// ---------------------------------------------------------------------------
async function openDrill(tradeId) {
  try {
    const { trade } = await api(`/api/trades/${encodeURIComponent(tradeId)}`);
    const dialog = $('#drill');
    $('#drillTitle').textContent = `${trade.symbol} · ${trade.side} · ${trade.source}`;
    const line = (label, value, klass = '') =>
      `<tr class="${klass}"><td>${label}</td><td class="${cls(value)}">${money(value)}</td></tr>`;

    const pnlPct = trade.grossPnl !== 0
      ? (trade.grossPnl / (Number(trade.entryPrice) * Number(trade.qty))) * 100
      : 0;

    $('#drillBody').innerHTML = `
      <dl class="kv">
        <dt>ورود</dt><dd>${fmt(trade.entryPrice, 5)} · ${new Date(trade.entryTime).toLocaleString('fa-IR')}</dd>
        <dt>خروج</dt><dd>${fmt(trade.exitPrice, 5)} · ${new Date(trade.exitTime).toLocaleString('fa-IR')}</dd>
        <dt>حجم</dt><dd>${fmt(trade.qty, 6)} (${fmt(trade.notional)} USDT)</dd>
        <dt>نگهداری</dt><dd>${trade.barsHeld} کندل</dd>
        <dt>MFE / MAE</dt><dd>${fmt(trade.mfePct)}% / ${fmt(trade.maePct)}%</dd>
        <dt>علت خروج</dt><dd>${trade.exitReason || '—'}</dd>
        <dt>SL / TP</dt><dd>${fmt(trade.slInitial, 4)} / ${fmt(trade.tp, 4)}</dd>
      </dl>
      <table class="breakdown">
        <tr class="gross"><td>Gross PnL</td><td>${money(trade.grossPnl)}</td></tr>
        <tr class="sub"><td>Fee ورود</td><td>${money(-trade.feeEntry)}</td></tr>
        <tr class="sub"><td>Fee خروج</td><td>${money(-trade.feeExit)}</td></tr>
        <tr class="sub"><td>Slippage ورود</td><td>${money(-trade.slippageEntry)}</td></tr>
        <tr class="sub"><td>Slippage خروج</td><td>${money(-trade.slippageExit)}</td></tr>
        <tr class="sub"><td>Spread</td><td>${money(-trade.spreadCost)}</td></tr>
        <tr class="sub"><td>Funding</td><td>${money(-trade.fundingPaid)}</td></tr>
        <tr class="net"><td>Net PnL</td><td class="${cls(trade.netPnl)}">${money(trade.netPnl)}</td></tr>
      </table>
      <p class="hint">
        جمع هزینه‌ها: ${fmt(trade.totalCosts)} USDT — یعنی
        ${trade.grossPnl !== 0 ? `${fmt(Math.abs(trade.totalCosts / trade.grossPnl) * 100, 1)}%` : '—'}
        از حرکت ناخالص قیمت. حرکت قیمت: ${fmt(pnlPct)}%.
      </p>`;
    dialog.showModal();
  } catch (error) {
    alert(error.message);
  }
}

// ---------------------------------------------------------------------------
// refresh loop
// ---------------------------------------------------------------------------
async function refresh() {
  try {
    const [stateBody, metricsBody, tradesBody, equityBody] = await Promise.all([
      api('/api/state'), api('/api/metrics'), api('/api/trades?limit=200'), api('/api/equity'),
    ]);
    state = stateBody;
    metrics = metricsBody;
    feedSymbols = state.feed?.symbols || feedSymbols;

    $('#symbols').innerHTML = feedSymbols.map(symbol => `<option value="${symbol}">`).join('');
    renderBadges();
    renderStats();
    renderPositions();
    renderHistory(tradesBody.trades);
    renderCostTable();
    renderCompare();
    drawEquity(equityBody.curve);
    drawCostPie([
      { value: metrics.fees, color: '#f0883e' },
      { value: metrics.slippage, color: '#58a6ff' },
      { value: metrics.spread, color: '#bc8cff' },
      { value: metrics.funding, color: '#39c5cf' },
    ]);
    drawTradeBars(tradesBody.trades);
    drawEquity(equityBody.curve);
  } catch (error) {
    $('#feedBadge').textContent = 'offline';
    $('#feedBadge').className = 'badge err';
  }
}

function bind() {
  document.addEventListener('click', async (event) => {
    const closeId = event.target.dataset?.close;
    if (closeId) {
      event.stopPropagation();
      await api('/api/trade/close', { method: 'POST', body: JSON.stringify({ tradeId: closeId }) });
      refresh();
      return;
    }
    const row = event.target.closest('tr[data-id]');
    if (row && !event.target.closest('button')) openDrill(row.dataset.id);
  });

  $('#buyBtn').onclick = () => placeTrade('LONG');
  $('#sellBtn').onclick = () => placeTrade('SHORT');
  $('#refreshBtn').onclick = refresh;

  async function placeTrade(side) {
    const payload = {
      symbol: $('#symbol').value.trim().toUpperCase(),
      side,
      notional: Number($('#notional').value),
      leverage: Number($('#leverage').value),
      orderType: $('#orderType').value,
      sl: $('#sl').value === '' ? null : Number($('#sl').value),
      tp: $('#tp').value === '' ? null : Number($('#tp').value),
    };
    try {
      const result = await api('/api/trade/open', { method: 'POST', body: JSON.stringify(payload) });
      $('#manualHint').textContent = `${side} باز شد · ${result.tradeId}`;
      refresh();
    } catch (error) {
      $('#manualHint').textContent = `خطا: ${error.message}`;
    }
  }

  $('#autoStart').onclick = async () => {
    await api('/api/auto/start', { method: 'POST', body: '{}' });
    refresh();
  };
  $('#autoStop').onclick = async () => {
    await api('/api/auto/stop', { method: 'POST', body: '{}' });
    refresh();
  };
  $('#autoApply').onclick = async () => {
    await api('/api/auto/params', {
      method: 'POST',
      body: JSON.stringify({
        orderMargin: Number($('#pOrderMargin').value),
        leverage: Number($('#pLeverage').value),
        dailyLossLimitPct: Number($('#pDailyLoss').value),
        maxOpenPositions: Number($('#pMaxPos').value),
      }),
    });
    refresh();
  };
  $('#panicBtn').onclick = async () => {
    if (!confirm('همهٔ پوزیشن‌ها بسته شوند؟')) return;
    await api('/api/panic', { method: 'POST', body: '{}' });
    refresh();
  };
  $('#resetBtn').onclick = async () => {
    if (!confirm('تاریخچه و حساب پاک شود؟')) return;
    await api('/api/account/reset', { method: 'POST', body: '{}' });
    refresh();
  };
  $('#sourceFilter').onchange = refresh;

  // live stream: refresh the cheap parts on every event, full refresh rarely
  if (typeof EventSource !== 'undefined') {
    const stream = new EventSource('/ws');
    let pending = null;
    stream.onmessage = () => {
      if (pending) return;
      pending = setTimeout(() => { pending = null; refresh(); }, 700);
    };
  }
  window.addEventListener('resize', () => refresh());
}

bind();
refresh();
setInterval(refresh, 4000);
