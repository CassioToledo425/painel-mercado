'use strict';

const REFRESH_SECONDS = 300;
const CACHE_PREFIX = 'painel_mercado_v3_';
// Indicadores do BCB/IBGE mudam no máximo uma vez por dia (a maioria é mensal):
// a TV só volta a consultá-los depois deste intervalo.
const MACRO_TTL_MS = 60 * 60 * 1000;
// Câmbio considerado atrasado se tiver mais que isso durante o horário comercial.
const FX_MAX_AGE_MIN = 45;
// Tolerância após o início de cada janela da B3 (08h, 12h, 16h) antes de sinalizar atraso.
const B3_GRACE_MIN = 60;
const B3_SLOTS = [8, 12, 16];
const TIMEZONE = 'America/Sao_Paulo';
let secondsLeft = REFRESH_SECONDS;
let syncing = false;

// ---------- Data/hora dos dados (horário de Brasília) ----------

function spParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), weekday: parts.weekday,
  };
}

function isWeekdaySP(date = new Date()) {
  const w = spParts(date).weekday;
  return w !== 'Sat' && w !== 'Sun';
}

function minutesOfDaySP(date = new Date()) {
  const p = spParts(date);
  return p.hour * 60 + p.minute;
}

function sameDaySP(a, b) {
  const pa = spParts(a);
  const pb = spParts(b);
  return pa.year === pb.year && pa.month === pb.month && pa.day === pb.day;
}

// "14:22" se for de hoje; "27/11 20:21" se for de outro dia.
function fmtWhen(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const p = spParts(d);
  const hhmm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  if (sameDaySP(d, new Date())) return hhmm;
  return `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')} ${hhmm}`;
}

function ageMinutes(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? (Date.now() - ms) / 60000 : Infinity;
}

// Horário em que o câmbio deveria estar sendo atualizado (dias úteis, 08h–18h30).
function isFxWindow(now = new Date()) {
  const m = minutesOfDaySP(now);
  return isWeekdaySP(now) && m >= 8 * 60 && m <= 18 * 60 + 30;
}

// A B3 está atrasada se já passou a tolerância da janela mais recente e o dado é anterior a ela.
function isB3Late(updatedAtIso, now = new Date()) {
  if (!isWeekdaySP(now)) return false;
  const m = minutesOfDaySP(now);
  const slot = [...B3_SLOTS].reverse().find((h) => m >= h * 60 + B3_GRACE_MIN);
  if (slot === undefined) return false;
  const minutesSinceSlot = m - slot * 60;
  return ageMinutes(updatedAtIso) > minutesSinceSlot;
}

function fmt(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('pt-BR', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${fmt(n)}%`;
}

function pctClass(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 'neutral';
  return n > 0 ? 'up' : 'down';
}

function arrow(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return '• ';
  return n > 0 ? '▲ ' : '▼ ';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function setKpi(id, value, pct = null, note = '') {
  const valueEl = document.getElementById(`${id}-val`);
  if (valueEl) {
    valueEl.textContent = value;
    valueEl.classList.remove('placeholder');
  }

  const pctEl = document.getElementById(`${id}-pct`);
  if (!pctEl) return;

  const n = Number(pct);
  if (pct !== null && pct !== undefined && Number.isFinite(n)) {
    pctEl.textContent = `${arrow(n)}${fmtPct(n)}`;
    pctEl.className = `kpi-box-delta ${pctClass(n)}`;
  } else {
    pctEl.textContent = note || '';
    pctEl.className = 'kpi-box-delta neutral';
  }
}

function setKpiUnavailable(id, note = 'Fonte indisponível') {
  setKpi(id, '—', null, note);
}

// Acrescenta a hora do dado ao lado da variação; em âmbar com aviso quando atrasado.
function setKpiAsOf(id, iso, stale = false) {
  const pctEl = document.getElementById(`${id}-pct`);
  const when = fmtWhen(iso);
  if (!pctEl || !when) return;
  const span = document.createElement('span');
  span.className = stale ? 'kpi-asof stale' : 'kpi-asof';
  span.textContent = stale ? ` · ⚠ dado de ${when}` : ` · ${when}`;
  pctEl.appendChild(span);
}

function setPanelAsOf(id, prefix, iso, stale = false) {
  const el = document.getElementById(id);
  if (!el) return;
  const when = fmtWhen(iso);
  el.textContent = when ? (stale ? `⚠ ${prefix} · dado de ${when}` : `${prefix} · ${when}`) : prefix;
  el.classList.toggle('stale', Boolean(stale));
}

function setPanelMessage(id, message) {
  const el = document.getElementById(id);
  if (el) {
    el.innerHTML = `<div style="padding:16px;opacity:.72">${escapeHtml(message)}</div>`;
  }
}

function writeCache(key, data) {
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({
      savedAt: new Date().toISOString(),
      data,
    }));
  } catch (_) {}
}

function readCache(key) {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    return raw ? JSON.parse(raw)?.data ?? null : null;
  } catch (_) {
    return null;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      ...options,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}, timeoutMs = 12000) {
  const response = await fetchWithTimeout(url, options, timeoutMs);
  return response.json();
}

// Consulta BCB/IBGE no máximo uma vez por MACRO_TTL_MS por TV. Em falha de rede,
// mantém o comportamento anterior (indicador indisponível), sem mostrar valor velho.
async function fetchJsonCached(url, ttlMs = MACRO_TTL_MS) {
  const key = CACHE_PREFIX + 'ttl_' + url;
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const cached = JSON.parse(raw);
      if (cached && Date.now() - cached.savedAt < ttlMs) return cached.data;
    }
  } catch (_) {}

  const data = await fetchJson(url);
  try {
    localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
  } catch (_) {}
  return data;
}

async function fetchStaticJson(url, cacheKey) {
  try {
    const separator = url.includes('?') ? '&' : '?';
    const data = await fetchJson(`${url}${separator}v=${Date.now()}`, {}, 10000);
    writeCache(cacheKey, data);
    return { data, fromNetwork: true };
  } catch (error) {
    const cached = readCache(cacheKey);
    if (cached) return { data: cached, fromNetwork: false };
    throw error;
  }
}

function compoundPercent(values) {
  const nums = values.map(Number).filter(Number.isFinite);
  if (!nums.length) return null;
  return (nums.reduce((factor, v) => factor * (1 + v / 100), 1) - 1) * 100;
}

function latestBcbValue(payload) {
  if (!Array.isArray(payload) || !payload.length) throw new Error('Série BCB vazia');
  const row = payload[payload.length - 1];
  const value = Number(String(row.valor).replace(',', '.'));
  if (!Number.isFinite(value)) throw new Error('Valor BCB inválido');
  return { value, date: row.data };
}

function latestIbgeSeries(variable) {
  const resultados = variable?.resultados ?? [];
  for (const resultado of resultados) {
    for (const serie of (resultado?.series ?? [])) {
      const values = serie?.serie;
      if (!values || typeof values !== 'object') continue;
      const entries = Object.entries(values)
        .filter(([, v]) => v !== null && v !== '' && v !== '-' && v !== '...')
        .sort(([a], [b]) => String(a).localeCompare(String(b)));
      if (!entries.length) continue;
      const [period, raw] = entries[entries.length - 1];
      const value = Number(String(raw).replace(',', '.'));
      if (Number.isFinite(value)) return { period, value };
    }
  }
  return null;
}

function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function formatPeriod(period) {
  const s = String(period ?? '');
  if (!/^\d{6}$/.test(s)) return s;
  const months = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
  return `${months[Number(s.slice(4,6)) - 1]}/${s.slice(0,4)}`;
}

// "202610" ou "01/10/2026" → "out/26"
function shortMonth(period) {
  const months = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
  const s = String(period ?? '');
  let m = /^(\d{4})(\d{2})$/.exec(s);
  if (m) return `${months[Number(m[2]) - 1]}/${m[1].slice(2)}`;
  m = /^\d{2}\/(\d{2})\/(\d{4})$/.exec(s);
  if (m) return `${months[Number(m[1]) - 1]}/${m[2].slice(2)}`;
  return '';
}

function setInfiniteTicker(elementId, items) {
  const el = document.getElementById(elementId);
  if (!el) return;
  const safe = items.length ? items : ['Fonte temporariamente indisponível'];
  const html = safe.map((text) =>
    `<span class="ticker-item"><span class="ticker-bullet">◆</span>${escapeHtml(text)}</span>`
  ).join('');
  el.innerHTML = html + html;
}

async function fetchCambio() {
  try {
    const d = await fetchJson('https://economia.awesomeapi.com.br/last/USD-BRL,EUR-BRL');
    if (!d?.USDBRL || !d?.EURBRL) throw new Error('Câmbio incompleto');
    setKpi('usd', `R$ ${fmt(d.USDBRL.bid)}`, Number(d.USDBRL.pctChange));
    setKpi('eur', `R$ ${fmt(d.EURBRL.bid)}`, Number(d.EURBRL.pctChange));
    const stale = d.status === 'stale' || (isFxWindow() && ageMinutes(d.updatedAt) > FX_MAX_AGE_MIN);
    setKpiAsOf('usd', d.updatedAt, stale);
    setKpiAsOf('eur', d.updatedAt, stale);
    return !stale;
  } catch (error) {
    console.error('Câmbio:', error);
    setKpiUnavailable('usd');
    setKpiUnavailable('eur');
    return false;
  }
}

async function fetchSelicAndCDI() {
  const [selic, cdi] = await Promise.allSettled([
    fetchJsonCached('https://api.bcb.gov.br/dados/serie/bcdata.sgs.432/dados/ultimos/1?formato=json'),
    fetchJsonCached('https://api.bcb.gov.br/dados/serie/bcdata.sgs.4389/dados/ultimos/1?formato=json'),
  ]);
  let ok = true;

  try {
    if (selic.status !== 'fulfilled') throw selic.reason;
    setKpi('selic', `${fmt(latestBcbValue(selic.value).value)}%`);
  } catch (error) {
    console.error('Selic:', error); ok = false; setKpiUnavailable('selic');
  }

  try {
    if (cdi.status !== 'fulfilled') throw cdi.reason;
    setKpi('cdi', `${fmt(latestBcbValue(cdi.value).value)}%`);
  } catch (error) {
    console.error('CDI:', error); ok = false; setKpiUnavailable('cdi');
  }

  return ok;
}

async function fetchInflacao() {
  const [ipca, igpm] = await Promise.allSettled([
    fetchJsonCached('https://servicodados.ibge.gov.br/api/v3/agregados/1737/periodos/-1/variaveis/2265?localidades=N1[all]'),
    fetchJsonCached('https://api.bcb.gov.br/dados/serie/bcdata.sgs.28655/dados/ultimos/12?formato=json'),
  ]);
  let ok = true;

  try {
    if (ipca.status !== 'fulfilled') throw ipca.reason;
    const variable = Array.isArray(ipca.value) ? ipca.value[0] : null;
    const latest = latestIbgeSeries(variable);
    if (!latest) throw new Error('IPCA sem valor');
    setKpi('ipca', `${fmt(latest.value)}%`);
    const ref = shortMonth(latest.period);
    setText('ipca-ref', ref ? `Acum. 12m · ${ref}` : 'Acumulado 12m');
  } catch (error) {
    console.error('IPCA:', error); ok = false; setKpiUnavailable('ipca');
  }

  try {
    if (igpm.status !== 'fulfilled') throw igpm.reason;
    const acc12 = compoundPercent(igpm.value.map((row) => Number(String(row.valor).replace(',', '.'))));
    if (!Number.isFinite(acc12)) throw new Error('IGP-M inválido');
    setKpi('igpm', `${fmt(acc12)}%`);
    const ref = shortMonth(igpm.value[igpm.value.length - 1]?.data);
    setText('igpm-ref', ref ? `Acum. 12m · ${ref}` : 'Acumulado 12m');
  } catch (error) {
    console.error('IGP-M:', error); ok = false; setKpiUnavailable('igpm');
  }

  return ok;
}

function renderBRStocks(payload) {
  const stocks = Array.isArray(payload?.stocks) ? payload.stocks : [];
  if (!stocks.length) {
    setPanelMessage('br-stocks', 'Cotações B3 temporariamente indisponíveis');
    setKpiUnavailable('ibov');
    return;
  }

  const names = {
    VALE3: 'Vale ON', GGBR4: 'Gerdau PN', PETR4: 'Petrobras PN',
    ARML3: 'Armac ON', CYRE3: 'Cyrela ON', MRVE3: 'MRV ON',
    ITUB4: 'Itaú Unibanco', BBDC4: 'Bradesco PN', WEGE3: 'WEG ON', MGLU3: 'Magazine Luiza',
  };

  document.getElementById('br-stocks').innerHTML = stocks.map((s) => {
    const pct = Number(s.changePercent);
    return `<div class="stock-row">
      <span class="s-ticker">${escapeHtml(s.symbol)}</span>
      <span class="s-name">${escapeHtml(names[s.symbol] || s.name || s.symbol)}</span>
      <span class="s-price">R$ ${fmt(s.price)}</span>
      <span class="s-pct ${pctClass(pct)}">${arrow(pct)}${fmtPct(pct)}</span>
    </div>`;
  }).join('');

  const stale = payload?.status === 'stale' || isB3Late(payload?.updatedAt);
  setPanelAsOf('br-asof', 'B3', payload?.updatedAt, stale);

  return stale;
}

// ---------- Ibovespa a cada 15 min, minigráficos e selo de pregão ----------

let lastIntraday = null;

function renderIbovKpi(brapi, intraday) {
  const live = intraday?.series?.IBOV;
  if (live && Number.isFinite(Number(live.price))) {
    const asOf = Number.isFinite(live.marketTime) ? new Date(live.marketTime * 1000).toISOString() : intraday.updatedAt;
    const stale = intraday.status === 'stale' || (isB3SessionNow(intraday) && ageMinutes(intraday.updatedAt) > FX_MAX_AGE_MIN);
    setKpi('ibov', `${fmt(live.price, 0)} pts`, Number(live.changePercent));
    setKpiAsOf('ibov', asOf, stale);
    return !stale;
  }
  const ibov = brapi?.ibovespa;
  if (ibov && Number.isFinite(Number(ibov.price))) {
    const stale = brapi?.status === 'stale' || isB3Late(brapi?.updatedAt);
    setKpi('ibov', `${fmt(ibov.price, 0)} pts`, Number(ibov.changePercent));
    setKpiAsOf('ibov', brapi?.updatedAt, stale);
    return !stale;
  }
  setKpiUnavailable('ibov');
  return false;
}

function renderSpark(id, data) {
  const svg = document.getElementById(id);
  if (!svg) return;
  const points = Array.isArray(data?.points) ? data.points.filter((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]) && p[1] > 0) : [];
  if (points.length < 2) { svg.innerHTML = ''; return; }

  const W = 200, H = 60, PAD = 4;
  const base = Number(data.previousClose);
  const values = points.map((p) => p[1]);
  const lo = Math.min(...values, Number.isFinite(base) ? base : Infinity);
  const hi = Math.max(...values, Number.isFinite(base) ? base : -Infinity);
  const span = hi - lo || 1;
  const t0 = points[0][0];
  const tSpan = points[points.length - 1][0] - t0 || 1;
  const x = (t) => (((t - t0) / tSpan) * W).toFixed(1);
  const y = (v) => (PAD + (1 - (v - lo) / span) * (H - PAD * 2)).toFixed(1);

  const line = points.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t)},${y(v)}`).join(' ');
  const area = `${line} L${x(points[points.length - 1][0])},${H} L0,${H} Z`;
  const cls = pctClass(Number(data.changePercent));
  const baseLine = Number.isFinite(base) ? `<line class="spark-base" x1="0" x2="${W}" y1="${y(base)}" y2="${y(base)}"></line>` : '';
  svg.innerHTML = `<path class="spark-area ${cls}" d="${area}"></path>${baseLine}<path class="spark-line ${cls}" d="${line}"></path>`;
}

// Horário de pregão (hh:mm de Brasília) vindo do Yahoo; padrão 10h00–17h00.
function b3SessionMinutes(intraday) {
  const sess = intraday?.b3Session;
  if (sess && Number.isFinite(sess.start) && Number.isFinite(sess.end)) {
    const open = minutesOfDaySP(new Date(sess.start * 1000));
    const close = minutesOfDaySP(new Date(sess.end * 1000));
    if (close > open) return { open, close };
  }
  return { open: 10 * 60, close: 17 * 60 };
}

function isB3SessionNow(intraday, now = new Date()) {
  if (!isWeekdaySP(now)) return false;
  const { open, close } = b3SessionMinutes(intraday);
  const m = minutesOfDaySP(now);
  return m >= open && m < close;
}

function renderMarketStatus(intraday = lastIntraday, now = new Date()) {
  const el = document.getElementById('market-status');
  if (!el) return;
  const set = (text, cls) => { el.textContent = text; el.className = `market-status ${cls}`; };
  if (!isWeekdaySP(now)) return set('B3 fechada · fim de semana', 'closed');

  const { open, close } = b3SessionMinutes(intraday);
  const m = minutesOfDaySP(now);
  const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}h${String(mins % 60).padStart(2, '0')}`;
  const lastTrade = Number(intraday?.series?.IBOV?.marketTime);
  const tradedToday = Number.isFinite(lastTrade) && sameDaySP(new Date(lastTrade * 1000), now);

  if (m < open) return set(`Pré-abertura · abre ${hhmm(open)}`, 'pre');
  if (m < close) {
    // Meia hora depois da abertura sem nenhum negócio no dia: feriado ou pregão suspenso.
    if (!tradedToday && intraday && m >= open + 30) return set('Sem pregão hoje', 'alert');
    return set('B3 aberta', 'open');
  }
  if (intraday && !tradedToday) return set('Sem pregão hoje', 'closed');
  return set(`B3 fechada · ${hhmm(close)}`, 'closed');
}

async function fetchIntraday() {
  try {
    const { data } = await fetchStaticJson('./data/intraday.json', 'intraday');
    lastIntraday = data;
    renderSpark('usd-spark', data?.series?.USDBRL);
    renderSpark('eur-spark', data?.series?.EURBRL);
    renderSpark('ibov-spark', data?.series?.IBOV);
    return data;
  } catch (error) {
    console.error('Intraday:', error);
    return null;
  } finally {
    renderMarketStatus();
  }
}

// ---------- Expectativas Focus ----------

async function fetchFocus() {
  try {
    const { data } = await fetchStaticJson('./data/focus.json', 'focus');
    const selic = Number(data?.selic?.median);
    const ipca = Number(data?.ipca?.median);
    const year = String(data?.year ?? '');
    const old = data?.status === 'stale' ? ' (ant.)' : '';
    setText('selic-focus', Number.isFinite(selic) ? `Focus fim ${year}: ${fmt(selic)}%${old}` : 'Banco Central');
    setText('ipca-focus', Number.isFinite(ipca) ? `Focus ${year}: ${fmt(ipca)}%${old}` : 'IBGE');
    return data?.status === 'ok';
  } catch (error) {
    console.error('Focus:', error);
    setText('selic-focus', 'Banco Central');
    setText('ipca-focus', 'IBGE');
    return false;
  }
}

async function fetchStocksAndIndex() {
  try {
    const [{ data, fromNetwork }, intraday] = await Promise.all([
      fetchStaticJson('./data/brapi.json', 'brapi'),
      fetchIntraday(),
    ]);
    const stale = renderBRStocks(data);
    const ibovOk = renderIbovKpi(data, intraday);
    return fromNetwork && data?.status === 'ok' && !stale && ibovOk;
  } catch (error) {
    console.error('B3:', error);
    setPanelMessage('br-stocks', 'Cotações B3 temporariamente indisponíveis');
    setKpiUnavailable('ibov');
    return false;
  }
}

function renderGlobalStocks(payload) {
  const stocks = Array.isArray(payload?.stocks) ? payload.stocks : [];
  if (!stocks.length) {
    setPanelMessage('global-stocks', 'Mercado global temporariamente indisponível');
    return;
  }

  const labels = { '^GSPC': 'SPX', '^IXIC': 'NASDAQ', 'DX-Y.NYB': 'DXY', '^TNX': 'US10Y', 'BZ=F': 'BRENT', 'HG=F': 'COBRE' };
  const formatPrice = (s) => {
    if (!Number.isFinite(Number(s.price)) || s.price === null) return '—';
    if (s.unit === 'pct') return `${fmt(s.price)}%`;
    if (s.unit === 'pts') return Number(s.price) >= 1000 ? `${fmt(s.price, 0)}` : fmt(s.price);
    return `US$ ${fmt(s.price)}`;
  };

  document.getElementById('global-stocks').innerHTML = stocks.map((s) => {
    const pct = s.unavailable ? NaN : Number(s.changePercent);
    const note = s.unavailable ? ' · indisponível' : s.stale ? ' · último dado válido' : '';
    return `<div class="stock-row">
      <span class="s-ticker">${escapeHtml(labels[s.symbol] || s.symbol)}</span>
      <span class="s-name">${escapeHtml((s.name || s.symbol) + note)}</span>
      <span class="s-price">${escapeHtml(formatPrice(s))}</span>
      <span class="s-pct ${pctClass(pct)}">${Number.isFinite(pct) ? arrow(pct) + fmtPct(pct) : '—'}</span>
    </div>`;
  }).join('');

  setPanelAsOf('global-asof', 'Índices e commodities', payload?.updatedAt, payload?.status === 'stale');
}

async function fetchGlobalStocks() {
  try {
    const { data, fromNetwork } = await fetchStaticJson('./data/global.json', 'global');
    renderGlobalStocks(data);
    return fromNetwork && data?.status === 'ok';
  } catch (error) {
    console.error('Global:', error);
    setPanelMessage('global-stocks', 'Mercado global temporariamente indisponível');
    return false;
  }
}

async function fetchInfoMoneyNews() {
  try {
    const rss = encodeURIComponent('https://www.infomoney.com.br/mercados/feed/');
    const data = await fetchJson(`https://api.rss2json.com/v1/api.json?rss_url=${rss}`);
    const titles = Array.isArray(data?.items)
      ? data.items.slice(0, 15).map((item) => String(item.title || '').trim()).filter(Boolean)
      : [];
    if (!titles.length) throw new Error('RSS vazio');
    writeCache('news', titles);
    // Coletor sem conseguir atualizar: manchetes antigas ficam marcadas.
    if (data?.status === 'stale') {
      setInfiniteTicker('news-ticker', titles.map((t) => `${t} · último feed válido`));
      return false;
    }
    setInfiniteTicker('news-ticker', titles);
    return true;
  } catch (error) {
    console.error('InfoMoney:', error);
    const cached = readCache('news');
    if (Array.isArray(cached) && cached.length) {
      setInfiniteTicker('news-ticker', cached.map((t) => `${t} · último feed válido`));
    } else {
      setInfiniteTicker('news-ticker', ['InfoMoney temporariamente indisponível']);
    }
    return false;
  }
}

async function fetchConstructionIndicators() {
  const items = [];
  const [incc, sinapi] = await Promise.allSettled([
    fetchJsonCached('https://api.bcb.gov.br/dados/serie/bcdata.sgs.7456/dados/ultimos/12?formato=json'),
    fetchJsonCached('https://servicodados.ibge.gov.br/api/v3/agregados/2296/periodos/-1/variaveis/all?localidades=N1[all]'),
  ]);
  let ok = true;

  try {
    if (incc.status !== 'fulfilled') throw incc.reason;
    const latest = latestBcbValue(incc.value);
    const acc12 = compoundPercent(incc.value.map((row) => Number(String(row.valor).replace(',', '.'))));
    items.push(`INCC-M/FGV: ${fmt(latest.value)}% no mês · ${fmt(acc12)}% em 12 meses · ref. ${latest.date}`);
  } catch (error) {
    console.error('INCC:', error); ok = false;
    items.push('INCC-M/FGV: fonte temporariamente indisponível');
  }

  try {
    if (sinapi.status !== 'fulfilled') throw sinapi.reason;
    const vars = Array.isArray(sinapi.value) ? sinapi.value : [];
    const findVar = (predicate) => vars.find((v) => predicate(normalizeText(v?.variavel)));
    const costVar = findVar((n) => n.includes('custo medio'));
    const monthVar = findVar((n) => n.includes('variacao') && n.includes('mes') && !n.includes('doze'));
    const twelveVar = findVar((n) => n.includes('variacao') && n.includes('doze'));
    const cost = latestIbgeSeries(costVar);
    const month = latestIbgeSeries(monthVar);
    const twelve = latestIbgeSeries(twelveVar);
    if (!cost && !month && !twelve) throw new Error('SINAPI sem valor');

    const parts = ['SINAPI/IBGE'];
    if (cost) parts.push(`R$ ${fmt(cost.value)}/m²`);
    if (month) parts.push(`${fmt(month.value)}% no mês`);
    if (twelve) parts.push(`${fmt(twelve.value)}% em 12 meses`);
    const period = cost?.period || month?.period || twelve?.period;
    if (period) parts.push(`ref. ${formatPeriod(period)}`);
    items.push(parts.join(' · '));
  } catch (error) {
    console.error('SINAPI:', error); ok = false;
    items.push('SINAPI/IBGE: fonte temporariamente indisponível');
  }

  setInfiniteTicker('construction-ticker', items);
  return ok;
}

function tick() {
  setText('clock', new Date().toLocaleTimeString('pt-BR'));
}

function updateCountdown() {
  secondsLeft -= 1;
  if (secondsLeft <= 0) {
    secondsLeft = REFRESH_SECONDS;
    fetchAll();
  }
  const m = Math.floor(secondsLeft / 60);
  const s = secondsLeft % 60;
  setText('next-update', `Próxima atualização: ${m}:${String(s).padStart(2, '0')}`);
}

async function fetchAll() {
  if (syncing) return;
  syncing = true;
  secondsLeft = REFRESH_SECONDS;
  setText('last-update', 'Sincronizando...');

  try {
    const results = await Promise.allSettled([
      fetchCambio(),
      fetchSelicAndCDI(),
      fetchInflacao(),
      fetchStocksAndIndex(),
      fetchGlobalStocks(),
      fetchInfoMoneyNews(),
      fetchConstructionIndicators(),
      fetchFocus(),
    ]);

    const failures = results.filter((r) => r.status !== 'fulfilled' || r.value !== true).length;
    const now = new Date().toLocaleTimeString('pt-BR');
    setText(
      'last-update',
      // Hora da leitura da tela; a hora de cada dado aparece junto do próprio dado.
      failures === 0 ? `Painel sincronizado às ${now}` : `Sincronizado às ${now} · ${failures} fonte(s) com alerta`
    );
  } finally {
    syncing = false;
  }
}

tick();
setInterval(tick, 1000);
// O selo de pregão muda de estado com o relógio, sem esperar a próxima sincronização.
setInterval(() => renderMarketStatus(), 60 * 1000);
setInterval(updateCountdown, 1000);
fetchAll();
