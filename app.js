'use strict';
// Приложение BTC: свечи Bybit в реальном времени + астро-фон + (позже) подписи ЛОНГ/ШОРТ модели ICT.
// Время на графике — МСК: все метки сдвинуты на +3 ч, поэтому «UTC» библиотеки = московские часы.

const MSK = 3 * 3600;
// Облачный (статический) режим — сайт на GitHub Pages без нашего сервера: свечи и цена — прямо с Bybit,
// опционы и фон — из файлов data/, подписи ICT и Replay — только в приложении на ПК.
const STATIC = !!window.APP_STATIC;
const SYMBOL = 'BTCUSDT';
const WS_URL = 'wss://stream.bybit.com/v5/public/linear';
const TFS = [
  { key: '1m', iv: '1', sec: 60 },
  { key: '5m', iv: '5', sec: 300 },
  { key: '15m', iv: '15', sec: 900 },
  { key: '1H', iv: '60', sec: 3600 },
  { key: '4H', iv: '240', sec: 14400 },
  { key: '1D', iv: 'D', sec: 86400 },
  { key: '1W', iv: 'W', sec: 604800 },
];
const TONE_RGB = {
  green: [38, 166, 91],
  yellow: [230, 190, 40],
  red: [235, 70, 70],
  purple: [155, 95, 225],
};
const TONE_EMOJI = { green: '🟢', yellow: '🟡', red: '🔴', purple: '🟣' };
const EVENT_ICON = { full_moon: '🌕', new_moon: '🌑', eclipse: '◐', station: '⟳', natal: '★', aspect: '✦' };

const $ = (id) => document.getElementById(id);
const state = {
  tf: null, bars: [], periods: [], events: [], signals: [],
  ws: null, wsTopic: null, ping: null,
  gen: 0, loadingOlder: false, noMoreOlder: false, refreshing: false,
  hover: null, // {time, x} под курсором
  astro: localStorage.getItem('astro') !== '0', // подписи только в нашем фоне и в его сторону
  replay: null, // режим Replay: {all, idx, orders, atEnd, playing, timer}
  pick: false,  // ждём клик по графику — точку старта Replay
};
// Replay включён или запускается — живые обновления не трогают график
function inReplay() { return !!(state.replay || state.replayPending); }
// «сейчас» для легенды: в Replay — время курсора, иначе текущее
function nowRef() {
  if (state.replay && state.bars.length) return state.bars[state.bars.length - 1].time + state.tf.sec;
  return Date.now() / 1000 + MSK;
}

// ---------- утилиты ----------
const pad = (n) => String(n).padStart(2, '0');
function mskWallToSec(dateStr, timeStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr ? timeStr.split(':').map(Number) : [0, 0];
  return Date.UTC(y, m - 1, d, hh, mm) / 1000;
}
function fmtDate(sec, withYear) {
  const d = new Date(sec * 1000);
  return pad(d.getUTCDate()) + '.' + pad(d.getUTCMonth() + 1) + (withYear ? '.' + String(d.getUTCFullYear()).slice(2) : '');
}
function fmtDT(sec) {
  const d = new Date(sec * 1000);
  const s = fmtDate(sec, true);
  return state.tf && state.tf.sec >= 86400 ? s : s + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}
const fmtPrice = (v) => v.toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
function showError(msg) { const e = $('error'); e.textContent = msg; e.hidden = !msg; }
function setStatus(kind, text) {
  const el = $('status');
  el.className = 'status ' + kind;
  el.textContent = text || ({ online: '● онлайн', offline: '○ нет связи', loading: '● загрузка', error: '● ошибка' }[kind]);
}

// ---------- график ----------
if (!window.LightweightCharts) {
  showError('Не загрузилась библиотека графика (unpkg.com). Проверьте интернет/VPN и обновите страницу.');
  throw new Error('no LightweightCharts');
}
const chart = LightweightCharts.createChart($('chart'), {
  autoSize: true,
  layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#b2b5be',
    fontFamily: 'system-ui, "Segoe UI", Roboto, Arial, sans-serif' },
  grid: { vertLines: { color: 'rgba(255,255,255,0.04)' }, horzLines: { color: 'rgba(255,255,255,0.04)' } },
  rightPriceScale: { borderColor: '#2a2e39' },
  timeScale: { borderColor: '#2a2e39', timeVisible: true, secondsVisible: false, rightOffset: 10 },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  localization: { locale: 'ru-RU', dateFormat: 'dd.MM.yy' },
});
const candles = chart.addCandlestickSeries({
  upColor: '#26a69a', downColor: '#ef5350', borderVisible: false,
  wickUpColor: '#26a69a', wickDownColor: '#ef5350',
  priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
});

// время ↔ логический индекс бара (работает и в будущем, правее последней свечи)
function timeToLogical(t) {
  const b = state.bars, n = b.length, step = state.tf.sec;
  if (!n) return null;
  if (t <= b[0].time) return (t - b[0].time) / step;
  if (t >= b[n - 1].time) return n - 1 + (t - b[n - 1].time) / step;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (b[mid].time <= t) lo = mid; else hi = mid; }
  return lo + (t - b[lo].time) / (b[hi].time - b[lo].time);
}
function logicalToTime(l) {
  const b = state.bars, n = b.length, step = state.tf.sec;
  if (!n) return null;
  if (l <= 0) return b[0].time + l * step;
  if (l >= n - 1) return b[n - 1].time + (l - (n - 1)) * step;
  const i = Math.floor(l);
  return b[i].time + (l - i) * (b[i + 1].time - b[i].time);
}
// библиотека переводит в координату только целый индекс — дробную часть досчитываем сами
function xOf(t) {
  let l = timeToLogical(t);
  if (l == null) return null;
  l -= 0.5; // время открытия бара = левый край свечи, а не её центр
  const ts = chart.timeScale();
  const i = Math.floor(l);
  const x0 = ts.logicalToCoordinate(i);
  if (x0 == null) return null;
  const f = l - i;
  return f ? x0 + f * (ts.logicalToCoordinate(i + 1) - x0) : x0;
}

// ---------- слой астро-фона (canvas под графиком) ----------
const bg = $('bg');
const ctx = bg.getContext('2d');
let drawPending = false;
function scheduleDraw() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => { drawPending = false; drawBg(); });
}
function drawBg() {
  const dpr = window.devicePixelRatio || 1;
  const W = bg.clientWidth, H = bg.clientHeight;
  if (bg.width !== Math.round(W * dpr) || bg.height !== Math.round(H * dpr)) {
    bg.width = Math.round(W * dpr); bg.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!state.bars.length) return;
  const ts = chart.timeScale();
  const paneW = ts.width(), paneH = H - ts.height();
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, paneW, paneH); ctx.clip();
  ctx.textAlign = 'center';

  for (const p of state.periods) {
    const x1 = xOf(p.startSec), x2 = xOf(p.endSec);
    if (x1 == null || x2 == null || x2 < 0 || x1 > paneW) continue;
    const [r, g, b] = TONE_RGB[p.tone];
    ctx.fillStyle = `rgba(${r},${g},${b},0.10)`;
    ctx.fillRect(x1, 0, x2 - x1, paneH);
    ctx.fillStyle = `rgba(${r},${g},${b},0.75)`;
    ctx.fillRect(x1, paneH - 4, x2 - x1, 4);
    const vis1 = Math.max(x1, 0), vis2 = Math.min(x2, paneW);
    if (vis2 - vis1 > 20) {
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.fillStyle = `rgba(${r},${g},${b},0.95)`;
      ctx.fillText(String(p.n), (vis1 + vis2) / 2, paneH - 9);
    }
  }
  ctx.font = '12px "Segoe UI Emoji", system-ui, sans-serif';
  for (const e of state.events) {
    const x = xOf(e.sec);
    if (x == null || x < 0 || x > paneW) continue;
    const hot = state.hover && Math.abs(state.hover.x - x) <= 6;
    ctx.strokeStyle = hot ? 'rgba(230,230,255,0.75)' : 'rgba(200,200,225,0.28)';
    ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, paneH - 30); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#e0e3eb';
    ctx.fillText(EVENT_ICON[e.kind] || '•', x, paneH - 22);
  }
  drawOptionCone(paneW);
  ctx.restore();
}

// ---------- легенда ----------
function periodAt(t) { return state.periods.find((p) => t >= p.startSec && t < p.endSec) || null; }
function updateLegend(param) {
  const tf = state.tf;
  let bar = param && param.seriesData ? param.seriesData.get(candles) : null;
  if (!bar) bar = state.bars[state.bars.length - 1];
  if (bar) {
    const chg = (bar.close - bar.open) / bar.open * 100;
    const cls = chg >= 0 ? 'up' : 'down';
    $('lg-ohlc').innerHTML =
      `<b>${SYMBOL}</b> · ${tf.key} · ${fmtDT(bar.time)} МСК &nbsp; ` +
      `O <span class="v">${fmtPrice(bar.open)}</span> H <span class="v">${fmtPrice(bar.high)}</span> ` +
      `L <span class="v">${fmtPrice(bar.low)}</span> C <span class="v">${fmtPrice(bar.close)}</span> ` +
      `<span class="${cls}">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</span>`;
  }
  const nowMsk = nowRef();
  const t = state.hover ? state.hover.time : nowMsk;
  const p = periodAt(t);
  $('lg-astro').innerHTML = p
    ? `${TONE_EMOJI[p.tone]} <b>Период ${p.n}</b> · ${fmtDate(p.startSec)}–${fmtDate(p.endSec - 86400)} · ${p.title} — ${p.read}`
    : (STATIC && !state.periods.length ? 'Астро-фон в облачной версии не опубликован'
      : 'Астро-фон: на эту дату нет данных (есть 10.11.2026 – 28.02.2027)');

  let ev = null, prefix = '';
  if (state.hover) {
    ev = state.events.find((e) => { const x = xOf(e.sec); return x != null && Math.abs(x - state.hover.x) <= 6; });
  }
  if (!ev) {
    ev = state.events.find((e) => e.sec > nowMsk);
    if (ev) {
      const days = (ev.sec - nowMsk) / 86400;
      prefix = 'Ближайшая дата: ';
      ev = { ...ev, tail: days >= 1 ? ` (через ${Math.round(days)} д)` : ` (через ${Math.max(1, Math.round(days * 24))} ч)` };
    }
  }
  $('lg-event').textContent = ev
    ? `${prefix}${EVENT_ICON[ev.kind] || '•'} ${ev.label} · ${fmtDate(ev.sec, true)} ${ev.t.slice(11)} МСК${ev.tail || ''}`
    : '';
  $('lg-ict').innerHTML = ictLine(nowMsk);
}
// строка состояния модели ICT: bias дня, окно, последняя сделка, что разрешает наш фон сейчас
const KZ_NAME = { london: 'Лондон', ny_am: 'Нью-Йорк', ny_idx: 'Нью-Йорк', ny_pm: 'NY после обеда', asia: 'Азия' };
function ruleNow(t) {
  const p = periodAt(t);
  if (!p) return 'вне рассчитанного фона — сделок нет';
  const sides = (state.tradeRule || {})[p.tone] || [];
  if (!sides.length) return `${TONE_EMOJI[p.tone]} — по правилу сделок нет`;
  return `${TONE_EMOJI[p.tone]} — только ${sides.map((s) => (s === 'long' ? 'лонг' : 'шорт')).join(' и ')}`;
}
function ictLine(t) {
  const parts = ['<b>ICT</b>'];
  if (STATIC) return parts.concat(['подписи ЛОНГ/ШОРТ — в приложении на ПК'].concat(state.periods.length ? ['фон ' + ruleNow(t)] : [])).join(' · ');
  const i = state.signalInfo && state.signalInfo.interval === state.tf.iv && state.signalInfo.ict;
  if (!i && !state.replay) parts.push('модель считается…');
  if (i && !state.replay) {
    if (i.day_bias != null) {
      const b = i.day_bias > 0 ? 'бычий' : i.day_bias < 0 ? 'медвежий' : 'нейтральный (цель взята, ждём слом)';
      parts.push(`bias дня (справка): ${b}${i.day_target ? ', цель ' + fmtPrice(i.day_target).replace(/,0$/, '') : ''}`);
    }
    if (i.uses_kz) parts.push(i.kz_now ? `окно: ${KZ_NAME[i.kz_now] || i.kz_now}` : 'вне окон (Лондон 02–05, NY 07–10 по NY)');
    if (state.astro) {
      parts.push(i.last ? `последняя в фоне: ${i.last.side === 'long' ? 'ЛОНГ' : 'ШОРТ'} ${fmtDT(i.last.t + MSK)}` : 'в фоне сделок не было');
    } else if (i.last_raw) {
      parts.push(`последняя: ${i.last_raw.side === 'long' ? 'ЛОНГ' : 'ШОРТ'} ${fmtDT(i.last_raw.t + MSK)}`);
    }
  }
  parts.push('фон ' + (state.astro ? ruleNow(t) : 'не учитывается'));
  return parts.join(' · ');
}
chart.subscribeCrosshairMove((param) => {
  if (!param || !param.point || param.logical == null || !state.bars.length) state.hover = null;
  else state.hover = { time: logicalToTime(param.logical), x: param.point.x };
  updateLegend(param);
  scheduleDraw();
});

// ---------- подписи ЛОНГ / ШОРТ (модель ICT считает сервер: /api/signals) ----------
// state.signals: [{time: секунды UTC, side: 'long'|'short', pending?: true}]
// В Replay: на курсоре X видно только известное к закрытию свечи X —
// исполненные лимиты (t_fill <= X) и стоящие лимиты (t_set <= X < исполнение/отмена).
function replaySignalList() {
  const rp = state.replay;
  const X = state.bars[state.bars.length - 1].time - MSK;
  const list = [];
  for (const o of rp.orders) {
    if (o.t_set > X) continue;
    if (o.t_fill != null && o.t_fill <= X) list.push({ time: o.t_fill, side: o.side });
    else if (X < (o.t_fill != null ? o.t_fill : o.t_end)) list.push({ time: o.t_set, side: o.side, pending: true });
  }
  return list;
}
function applySignals() {
  if (!state.bars.length) return;
  const first = state.bars[0].time;
  const lastT = state.bars[state.bars.length - 1].time;
  const markers = (state.replay ? replaySignalList() : state.signals)
    .map((s) => ({ ...s, t: s.time + MSK }))
    .filter((s) => s.t >= first && s.t <= lastT)
    .sort((a, b) => a.t - b.t)
    .map((s) => {
      const long = s.side === 'long';
      if (s.excluded) {   // ICT вошёл бы, но наш фон запрещает
        return { time: s.t, position: long ? 'belowBar' : 'aboveBar', color: '#9598a1',
          shape: long ? 'arrowUp' : 'arrowDown', text: (long ? 'ЛОНГ' : 'ШОРТ') + ' (вне фона)' };
      }
      return {
        time: s.t,
        position: long ? 'belowBar' : 'aboveBar',
        color: s.pending ? (long ? 'rgba(38,166,154,0.55)' : 'rgba(239,83,80,0.55)') : (long ? '#26a69a' : '#ef5350'),
        shape: s.pending ? 'circle' : (long ? 'arrowUp' : 'arrowDown'),
        text: (long ? 'ЛОНГ' : 'ШОРТ') + (s.pending ? ' лимит' : ''),
      };
    });
  candles.setMarkers(markers);
}
let sigTimer = null;
async function loadSignals() {
  if (inReplay()) return;
  const tf = state.tf, gen = state.gen;
  if (STATIC) { state.signals = []; state.signalInfo = null; updateLegend(); return; }
  try {
    const r = await fetch(`/api/signals?interval=${tf.iv}&astro=${state.astro ? 1 : 0}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    if (gen !== state.gen || inReplay()) return;
    const list = j.trades.map((x) => ({ time: x.t, side: x.side }));
    for (const x of j.live) list.push({ time: x.state === 'open' ? x.t : x.t_set, side: x.side, pending: x.state === 'limit' });
    // где ICT вошёл бы, но наш фон запрещает — серым
    if (state.astro && j.excluded) for (const x of j.excluded) list.push({ time: x.t, side: x.side, excluded: true });
    state.signals = list;
    state.signalInfo = j;
    applySignals();
    updateLegend();
  } catch (e) {
    console.warn('сигналы:', e);
  }
}
function scheduleSignals(ms) { clearTimeout(sigTimer); sigTimer = setTimeout(loadSignals, ms); }
window.app = { setSignals(list) { state.signals = list || []; applySignals(); }, loadSignals, state, chart,
  startReplay: (a) => startReplay(a), replayStep: (n) => replayStep(n), exitReplay: () => exitReplay() };

// ---------- данные Bybit ----------
async function fetchBars(iv, endMs) {
  if (STATIC) {
    const u = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${SYMBOL}&interval=${iv}&limit=1000` + (endMs ? `&end=${endMs}` : '');
    const j = await (await fetch(u)).json();
    if (j.retCode !== 0) throw new Error(j.retMsg);
    return j.result.list.slice().reverse().map((x) => ({ time: +x[0] / 1000 + MSK, open: +x[1], high: +x[2], low: +x[3], close: +x[4] }));
  }
  const url = `/api/klines?interval=${iv}&limit=1000` + (endMs ? `&end=${endMs}` : '');
  const r = await fetch(url);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j.map((x) => ({ time: x[0] / 1000 + MSK, open: x[1], high: x[2], low: x[3], close: x[4] }));
}

async function setTf(key) {
  const tf = TFS.find((t) => t.key === key) || TFS[3];
  // в Replay смена ТФ сохраняет момент (как в TradingView)
  const replayAt = state.replay && state.bars.length ? cursorCloseMs() : null;
  state.tf = tf;
  localStorage.setItem('tf', tf.key);
  for (const b of $('tfs').children) b.classList.toggle('active', b.dataset.key === tf.key);
  if (replayAt != null) return startReplay(replayAt);
  const gen = ++state.gen;
  state.bars = []; state.noMoreOlder = false; state.loadingOlder = false;
  candles.setData([]);
  scheduleDraw();
  setStatus('loading');
  try {
    const bars = await fetchBars(tf.iv);
    if (gen !== state.gen) return;
    state.bars = bars;
    chart.timeScale().applyOptions({ timeVisible: tf.sec < 86400 });
    candles.setData(bars);
    applySignals();
    chart.timeScale().scrollToRealTime();
    showError('');
    updateLegend();
    connectWs(tf.iv);
    state.signals = [];
    state.signalInfo = null;
    loadSignals();
  } catch (e) {
    if (gen !== state.gen) return;
    setStatus('error');
    showError('Нет данных Bybit: ' + e.message + '. Проверьте интернет/VPN.');
  }
  scheduleDraw();
}

// подгрузка истории при прокрутке влево
async function loadOlder() {
  if (state.loadingOlder || state.noMoreOlder || !state.bars.length) return;
  state.loadingOlder = true;
  const gen = state.gen;
  try {
    const endMs = (state.bars[0].time - MSK) * 1000 - 1;
    const older = (await fetchBars(state.tf.iv, endMs)).filter((b) => b.time < state.bars[0].time);
    if (gen !== state.gen) return;
    if (!older.length) { state.noMoreOlder = true; return; }
    const ts = chart.timeScale();
    const r = ts.getVisibleLogicalRange();
    state.bars = older.concat(state.bars);
    if (state.replay) { state.replay.all = older.concat(state.replay.all); state.replay.idx += older.length; }
    candles.setData(state.bars);
    applySignals();
    if (r) ts.setVisibleLogicalRange({ from: r.from + older.length, to: r.to + older.length });
  } catch (e) {
    console.warn('история:', e);
  } finally {
    if (gen === state.gen) state.loadingOlder = false;
  }
}
chart.timeScale().subscribeVisibleLogicalRangeChange((r) => {
  scheduleDraw();
  if (r && r.from < 30) loadOlder();
});
chart.timeScale().subscribeSizeChange(scheduleDraw);

// докачать свежие бары (после обрыва связи или пропуска)
async function refreshRecent() {
  if (state.refreshing || !state.bars.length || inReplay()) return;
  state.refreshing = true;
  const gen = state.gen;
  try {
    const fresh = await fetchBars(state.tf.iv);
    if (gen !== state.gen || !fresh.length || inReplay()) return;
    const keep = state.bars.filter((b) => b.time < fresh[0].time);
    state.bars = keep.concat(fresh);
    candles.setData(state.bars);
    applySignals();
    updateLegend();
    scheduleDraw();
  } catch (e) {
    console.warn('обновление:', e);
  } finally {
    state.refreshing = false;
  }
}

// ---------- реальное время: Bybit WebSocket ----------
function connectWs(iv) {
  const topic = `kline.${iv}.${SYMBOL}`;
  state.wsTopic = topic;
  if (state.ws) { const old = state.ws; state.ws = null; old.onclose = null; try { old.close(); } catch (_) {} }
  clearInterval(state.ping);
  const ws = new WebSocket(WS_URL);
  state.ws = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    ws.send(JSON.stringify({ op: 'subscribe', args: [topic] }));
    setStatus('online');
    state.ping = setInterval(() => { if (ws.readyState === 1) ws.send('{"op":"ping"}'); }, 20000);
  };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch (_) { return; }
    if (m.op === 'subscribe' && m.success === false) { setStatus('error', '● ошибка подписки'); return; }
    if (m.topic !== state.wsTopic || !Array.isArray(m.data)) return;
    for (const k of m.data) onKline(k);
  };
  ws.onerror = () => { try { ws.close(); } catch (_) {} };
  ws.onclose = () => {
    clearInterval(state.ping);
    if (state.ws !== ws) return;
    setStatus('offline');
    setTimeout(() => {
      if (state.ws !== ws) return;
      connectWs(state.tf.iv);
      if (opened) refreshRecent();
    }, 3000);
  };
}
function onKline(k) {
  const bars = state.bars;
  if (!bars.length || inReplay()) return;
  const b = { time: Math.floor(Number(k.start) / 1000) + MSK, open: +k.open, high: +k.high, low: +k.low, close: +k.close };
  const last = bars[bars.length - 1];
  if (b.time < last.time) return;
  if (b.time > last.time + state.tf.sec) { refreshRecent(); return; } // пропуск баров — докачать
  if (b.time === last.time) bars[bars.length - 1] = b; else bars.push(b);
  candles.update(b);
  if (!state.hover) updateLegend();
  if (b.time !== last.time) { scheduleDraw(); scheduleSignals(5000); } // прошлая свеча закрылась — пересчитать сигналы
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.tf && !inReplay() && (!state.ws || state.ws.readyState > 1)) {
    connectWs(state.tf.iv); refreshRecent();
  }
});

// ---------- Replay: отмотка назад и проигрывание без заглядывания в будущее ----------
const toBar = (x) => ({ time: x[0] / 1000 + MSK, open: x[1], high: x[2], low: x[3], close: x[4] });
// момент закрытия свечи под курсором Replay (мс UTC) — им задаётся точка Replay
function cursorCloseMs() { return (state.bars[state.bars.length - 1].time - MSK + state.tf.sec) * 1000; }
function stopWs() {
  if (state.ws) { const old = state.ws; state.ws = null; old.onclose = null; try { old.close(); } catch (_) {} }
  clearInterval(state.ping);
}
function fetchReplay(atMs, before, after) {
  return fetch(`/api/replay?interval=${state.tf.iv}&at=${Math.round(atMs)}&before=${before}&after=${after}&astro=${state.astro ? 1 : 0}`)
    .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText); return j; });
}
function rpTimeLabel() {
  if (!state.replay || !state.bars.length) return;
  const b = state.bars[state.bars.length - 1];
  $('rp-time').textContent = fmtDT(b.time) + ' МСК';
}
function pickMode(on) {
  state.pick = on;
  $('rp-hint').hidden = !on;
}
async function startReplay(atMs) {
  replayPause();
  pickMode(false);
  const gen = ++state.gen;
  state.replayPending = true;
  stopWs();
  setStatus('replay', '⏪ Replay: загрузка');
  try {
    const j = await fetchReplay(atMs, 1500, 3000);
    if (gen !== state.gen) return;
    state.replayPending = false;
    const all = j.bars.map(toBar);
    const cur = j.cursor / 1000 + MSK;
    let idx = all.findIndex((b) => b.time === cur);
    if (idx < 0) idx = all.length - 1;
    state.replay = { all, idx, orders: j.orders, atEnd: j.at_end, playing: false, timer: null, extending: false };
    state.bars = all.slice(0, idx + 1);
    state.noMoreOlder = false; state.loadingOlder = false;
    chart.timeScale().applyOptions({ timeVisible: state.tf.sec < 86400 });
    candles.setData(state.bars);
    applySignals();
    const n = state.bars.length;
    chart.timeScale().setVisibleLogicalRange({ from: n - 150, to: n + 25 });
    $('rp-panel').hidden = false;
    $('replay-btn').classList.add('on');
    rpTimeLabel();
    updateLegend();
    showError('');
    setStatus('replay', '⏪ Replay');
  } catch (e) {
    if (gen !== state.gen) return;
    state.replayPending = false;
    setStatus('error');
    showError('Replay: ' + e.message);
  }
  scheduleDraw();
}
// докачать окно вперёд, когда курсор дошёл до конца загруженного
async function extendReplay() {
  const rp = state.replay;
  if (!rp || rp.extending || rp.atEnd) return;
  rp.extending = true;
  const gen = state.gen;
  try {
    const cur = state.bars[state.bars.length - 1].time;
    const j = await fetchReplay(cursorCloseMs(), 200, 3000);
    if (gen !== state.gen || state.replay !== rp) return;
    const nb = j.bars.map(toBar).filter((b) => b.time > cur);
    const from = j.bars.length ? j.bars[0][0] / 1000 : Infinity;   // с этого времени лимиты пересчитаны заново
    rp.orders = rp.orders.filter((o) => o.t_set < from).concat(j.orders);
    rp.all = state.bars.slice().concat(nb);
    rp.idx = state.bars.length - 1;
    rp.atEnd = j.at_end;
  } catch (e) {
    console.warn('replay:', e);
  } finally {
    rp.extending = false;
  }
}
function replayStep(n = 1) {
  const rp = state.replay;
  if (!rp) return;
  let moved = false;
  for (let k = 0; k < n; k++) {
    if (rp.idx >= rp.all.length - 1) {
      if (rp.atEnd) { replayPause(); setStatus('replay', '⏪ Replay: дошли до текущего момента'); }
      else extendReplay();
      break;
    }
    rp.idx++;
    const b = rp.all[rp.idx];
    state.bars.push(b);
    candles.update(b);
    moved = true;
  }
  if (rp.all.length - 1 - rp.idx < 300) extendReplay();   // заранее
  if (!moved) return;
  applySignals();
  rpTimeLabel();
  if (!state.hover) updateLegend();
  scheduleDraw();
}
function replayPlay() {
  const rp = state.replay;
  if (!rp) return;
  rp.playing = true;
  $('rp-play').textContent = '⏸';
  const speed = Number($('rp-speed').value) || 3;
  const ms = Math.max(50, 1000 / speed);
  const per = Math.max(1, Math.round(speed * ms / 1000));
  clearInterval(rp.timer);
  rp.timer = setInterval(() => replayStep(per), ms);
}
function replayPause() {
  const rp = state.replay;
  if (!rp) return;
  rp.playing = false;
  clearInterval(rp.timer);
  $('rp-play').textContent = '▶';
}
function exitReplay() {
  replayPause();
  pickMode(false);
  state.replay = null;
  state.replayPending = false;
  $('rp-panel').hidden = true;
  $('replay-btn').classList.remove('on');
  setTf(state.tf.key);
}
chart.subscribeClick((param) => {
  if (!state.pick || !param || !param.point) return;
  let t = param.time;
  if (t == null && param.logical != null && state.bars.length) t = logicalToTime(param.logical);
  if (t == null) return;
  startReplay((Math.floor(t) - MSK + state.tf.sec) * 1000);   // курсор — на выбранной свече (закрытой)
});
document.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT')) return;
  if (e.key === 'Escape') { if (state.pick && !state.replay) pickMode(false); else if (state.replay) exitReplay(); }
  if (!state.replay) return;
  if (e.key === 'ArrowRight' && e.shiftKey) { e.preventDefault(); replayPause(); replayStep(1); }
  if (e.key === ' ') { e.preventDefault(); state.replay.playing ? replayPause() : replayPlay(); }
});
function setAstroBtn() {
  const b = $('astro-btn');
  b.textContent = state.astro ? 'Фон: вкл' : 'Фон: выкл';
  b.classList.toggle('on', state.astro);
  b.classList.toggle('off', !state.astro);
}

// ---------- опционы Deribit: коридоры к экспирациям и журнал пятниц ----------
const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const fmtK = (v) => (v == null ? '—' : '$' + (v / 1000).toFixed(1) + 'k');
const fmtR = (a, b) => (a == null ? '—' : (a / 1000).toFixed(1) + '–' + (b / 1000).toFixed(1));
state.opt = { data: null, sel: localStorage.getItem('optSel') || null, open: false };
async function loadOptions(refresh) {
  try {
    let j;
    if (STATIC) {
      const get = (u, d) => fetch(u, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : d)).catch(() => d);
      const [l, jr] = await Promise.all([get('data/options/latest.json', null), get('data/options/journal.json', [])]);
      j = { latest: l, journal: (jr || []).slice(0, 12), every_min: 60 };
    } else {
      j = await (await fetch('/api/options' + (refresh ? '?refresh=1' : ''))).json();
    }
    state.opt.data = j;
    const ex = j.latest ? j.latest.expiries : [];
    if (ex.length && !ex.some((e) => e.expiry === state.opt.sel)) state.opt.sel = ex[0].expiry;
    renderOptions();
    scheduleDraw();
  } catch (e) {
    console.warn('опционы:', e);
  }
}
const verdictCls = (v) => (v.startsWith('в середине') ? 'v-mid' : v.startsWith('внутри') ? 'v-in' : 'v-out');
function renderOptions() {
  const el = $('opt-panel');
  const j = state.opt.data;
  const close = '<button id="opt-x" title="Закрыть">✕</button>';
  if (!j || !j.latest) {
    el.innerHTML = `<div class="opt-head"><b>Опционы Deribit</b><span class="sp">${close}</span></div>` +
      (j && j.error ? 'Ошибка: ' + j.error : 'Срезов пока нет — первый будет в течение минуты.');
    $('opt-x').onclick = () => toggleOptions(false);
    return;
  }
  const L = j.latest;
  const t = Date.parse(L.t) / 1000 + MSK;
  let h = `<div class="opt-head"><b>Опционы Deribit</b><span>срез ${fmtDT(t)} МСК (${L.source === 'cloud' ? 'облако' : 'ПК'})</span>` +
    `<span>индекс $${Math.round(L.index).toLocaleString('ru-RU')}</span>${L.dvol ? `<span>DVOL ${L.dvol}</span>` : ''}` +
    `<span class="sp">${STATIC ? '' : '<button id="opt-r" title="Снять срез сейчас">⟳</button>'}${close}</span></div>`;
  h += '<table><tr><th>Экспирация</th><th>Медиана</th><th title="тыс. $">5 из 10, k</th><th title="тыс. $">8 из 10, k</th><th>ATM IV</th><th>RR25</th><th>Max pain</th><th>OI, BTC</th><th>P/C</th></tr>';
  for (const e of L.expiries) {
    const ed = new Date(Date.parse(e.expiry_utc) + MSK * 1000);
    h += `<tr class="ex${e.expiry === state.opt.sel ? ' sel' : ''}" data-x="${e.expiry}">` +
      `<td>${pad(ed.getUTCDate())}.${pad(ed.getUTCMonth() + 1)} <span style="color:#787b86">${Math.round(e.days)}д</span></td>` +
      `<td>${fmtK(e.p50)}</td><td>${fmtR(e.p25, e.p75)}</td><td>${fmtR(e.p10, e.p90)}</td>` +
      `<td>${e.atm_iv != null ? Math.round(e.atm_iv) + '%' : '—'}</td><td>${e.rr25 != null ? e.rr25.toFixed(1) : '—'}</td>` +
      `<td>${fmtK(e.max_pain)}</td><td>${Math.round((e.oi_btc || 0) / 1000)}k</td><td>${e.pc_ratio != null ? e.pc_ratio.toFixed(2) : '—'}</td></tr>`;
  }
  h += '</table>';
  if (j.journal && j.journal.length) {
    h += '<h4>Журнал пятниц: расчётная цена Deribit (11:00 МСК) против коридора</h4>' +
      '<table><tr><th>Пятница</th><th>Фон</th><th>Расчёт</th><th>Коридор за неделю</th><th>За сутки</th></tr>';
    for (const r of j.journal) {
      const ds = Date.parse(r.date + 'T08:00:00Z') / 1000 + MSK;
      const p = periodAt(ds);
      const cell = (x) => (x ? `<span class="${verdictCls(x.verdict)}">${x.verdict}</span>` : '—');
      h += `<tr><td>${fmtDate(ds, true)}</td><td>${p ? TONE_EMOJI[p.tone] : '—'}</td>` +
        `<td>$${Math.round(r.settle).toLocaleString('ru-RU')}</td><td>${cell(r.week)}</td><td>${cell(r.day)}</td></tr>`;
    }
    h += '</table>';
  }
  h += '<div class="opt-note">Щелчок по строке — коридор этой экспирации на графике: тёмно-синий — 5 из 10, светлый — 8 из 10, пунктир — медиана. ' +
    '«8 из 10» = 8 шансов из 10, что цена в момент экспирации (11:00 МСК) будет в этом диапазоне. Коридор — цена страховки, а не прогноз.<br>' +
    (STATIC ? 'Срезы снимает облако раз в час.' : `Срез раз в ${j.every_min} мин, пока запущено приложение; ${j.cloud ? 'срезы облака подтягиваются.' : 'облако не подключено.'}`) +
    (j.error ? '<br>Последняя ошибка: ' + j.error : '') + '</div>';
  el.innerHTML = h;
  for (const tr of el.querySelectorAll('tr.ex')) {
    tr.onclick = () => { state.opt.sel = tr.dataset.x; localStorage.setItem('optSel', state.opt.sel); renderOptions(); scheduleDraw(); };
  }
  $('opt-x').onclick = () => toggleOptions(false);
  if ($('opt-r')) $('opt-r').onclick = () => { $('opt-r').textContent = '…'; loadOptions(true); };
}
function toggleOptions(on) {
  state.opt.open = on == null ? !state.opt.open : on;
  $('opt-panel').hidden = !state.opt.open;
  $('opt-btn').classList.toggle('on', state.opt.open);
  if (state.opt.open) loadOptions();
  scheduleDraw();
}
// коридор выбранной экспирации — на подложке под свечами (от времени среза до экспирации)
function drawOptionCone(paneW) {
  const L = state.opt.open && state.opt.data && state.opt.data.latest;
  const e = L && L.expiries.find((x) => x.expiry === state.opt.sel);
  if (!e) return;
  const xa = xOf(Date.parse(L.t) / 1000 + MSK), xb = xOf(Date.parse(e.expiry_utc) / 1000 + MSK);
  if (xa == null || xb == null || xb < 0 || xa > paneW) return;
  const ys = [e.p10, e.p25, e.p50, e.p75, e.p90].map((p) => candles.priceToCoordinate(p));
  if (ys.some((v) => v == null)) return;
  const [y10, y25, y50, y75, y90] = ys;
  ctx.fillStyle = 'rgba(91,140,255,0.09)'; ctx.fillRect(xa, y90, xb - xa, y10 - y90);
  ctx.fillStyle = 'rgba(91,140,255,0.17)'; ctx.fillRect(xa, y75, xb - xa, y25 - y75);
  ctx.strokeStyle = 'rgba(150,180,255,0.9)'; ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(xa, y50); ctx.lineTo(xb, y50); ctx.stroke(); ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(91,140,255,0.7)';
  ctx.beginPath(); ctx.moveTo(Math.round(xb) + 0.5, 0); ctx.lineTo(Math.round(xb) + 0.5, Math.max(y10, y90) + 20); ctx.stroke();
  const lx = Math.min(xb, paneW) - 4;
  ctx.font = '11px system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(190,205,255,0.95)';
  ctx.fillText(`8 из 10 ${fmtK(e.p90)}`, lx, y90 - 3);
  ctx.fillText(`5 из 10 ${fmtK(e.p75)}`, lx, y75 - 3);
  ctx.fillText(`медиана ${fmtK(e.p50)}`, lx, y50 - 3);
  ctx.fillText(`${fmtK(e.p25)}`, lx, y25 + 12);
  ctx.fillText(`${fmtK(e.p10)}`, lx, y10 + 12);
  const ed = new Date(Date.parse(e.expiry_utc) + MSK * 1000);
  ctx.fillText(`экспирация ${WD[ed.getUTCDay()]} ${pad(ed.getUTCDate())}.${pad(ed.getUTCMonth() + 1)} 11:00`, lx, Math.min(y90, y10) - 18);
  ctx.textAlign = 'center';
}

// ---------- часы ----------
const fmtMsk = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtNy = new Intl.DateTimeFormat('ru-RU', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' });
function tickClock() { const d = new Date(); $('clk-msk').textContent = fmtMsk.format(d); $('clk-ny').textContent = fmtNy.format(d); }
setInterval(tickClock, 1000);
tickClock();

// ---------- старт ----------
async function init() {
  for (const tf of TFS) {
    const b = document.createElement('button');
    b.textContent = tf.key; b.dataset.key = tf.key;
    b.onclick = () => setTf(tf.key);
    $('tfs').appendChild(b);
  }
  setAstroBtn();
  $('astro-btn').onclick = () => {
    state.astro = !state.astro;
    localStorage.setItem('astro', state.astro ? '1' : '0');
    setAstroBtn();
    if (state.replay) startReplay(cursorCloseMs());
    else loadSignals();
  };
  $('replay-btn').onclick = () => { if (state.replay) exitReplay(); else pickMode(!state.pick); };
  $('opt-btn').onclick = () => toggleOptions();
  if (STATIC) { $('replay-btn').hidden = true; $('astro-btn').hidden = true; }
  setInterval(() => { if (state.opt.open) loadOptions(); }, 5 * 60 * 1000);   // новые срезы подхватываются сами
  $('rp-play').onclick = () => (state.replay && state.replay.playing ? replayPause() : replayPlay());
  $('rp-step').onclick = () => { replayPause(); replayStep(1); };
  $('rp-speed').onchange = () => { if (state.replay && state.replay.playing) replayPlay(); };
  $('rp-pick').onclick = () => { replayPause(); pickMode(true); };
  $('rp-exit').onclick = exitReplay;
  try {
    const a = await (await fetch(STATIC ? 'data/astro.json' : '/api/astro')).json();
    state.periods = a.periods.map((p) => ({ ...p, startSec: mskWallToSec(p.start), endSec: mskWallToSec(p.end) + 86400 }));
    state.tradeRule = a.trade_rule || {};
    state.events = a.events
      .map((e) => ({ ...e, sec: mskWallToSec(e.t.slice(0, 10), e.t.slice(11, 16)) }))
      .sort((x, y) => x.sec - y.sec);
  } catch (e) {
    console.warn('астро-фон не загрузился:', e);
  }
  new ResizeObserver(scheduleDraw).observe($('wrap'));
  setTf(localStorage.getItem('tf') || '1H');
}
init();
