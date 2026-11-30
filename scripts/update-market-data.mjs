import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
await mkdir(DATA_DIR, { recursive: true });

// B3_MODE controla o consumo da BRAPI:
//   off   → nunca consulta a BRAPI (pushes comuns). Só cria o arquivo inicial via Yahoo, se não existir.
//   auto  → consulta no máximo UMA vez por janela (08h, 12h e 16h, dias úteis, horário de Brasília).
//           Se o GitHub atrasar ou descartar a execução da janela, a próxima execução cobre a janela
//           pendente — sem nunca passar de 3 consultas por dia.
//   force → consulta agora (execução manual com "atualizar_b3" ou push com [refresh-b3]).
// Sem B3_MODE definido, vale "off" (padrão seguro para a cota da BRAPI).
const B3_MODE = ['off', 'auto', 'force'].includes(process.env.B3_MODE) ? process.env.B3_MODE : 'off';
const BRAPI_TOKEN = process.env.BRAPI_TOKEN ?? '';
const TIMEZONE = 'America/Sao_Paulo';
const B3_SLOTS = [8, 12, 16];
// Respostas que indicam token inválido ou cota esgotada: insistir só gastaria mais requisições.
const BRAPI_FATAL_STATUS = new Set([401, 402, 403, 429]);

const B3 = [
  ['VALE3', 'VALE3.SA', 'Vale ON'],
  ['PETR4', 'PETR4.SA', 'Petrobras PN'],
  ['ITUB4', 'ITUB4.SA', 'Itaú Unibanco'],
  ['BBDC4', 'BBDC4.SA', 'Bradesco PN'],
  ['WEGE3', 'WEGE3.SA', 'WEG ON'],
  ['MGLU3', 'MGLU3.SA', 'Magazine Luiza'],
];
const GLOBAL = [
  ['AAPL', 'Apple'], ['MSFT', 'Microsoft'], ['NVDA', 'NVIDIA'],
  ['GOOGL', 'Alphabet'], ['AMZN', 'Amazon'], ['META', 'Meta'],
];

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : null;

class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

async function getJson(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) throw new HttpError(response.status);
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function readPrevious(filename) {
  try { return JSON.parse(await readFile(path.join(DATA_DIR, filename), 'utf8')); }
  catch { return null; }
}

async function writeJson(filename, payload) {
  await writeFile(path.join(DATA_DIR, filename), JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

async function setOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`, 'utf8');
}

// ---------- Janelas da B3 (horário de Brasília) ----------

function zonedParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TIMEZONE,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short',
      hourCycle: 'h23',
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), weekday: parts.weekday,
  };
}

function zonedTimeToDate(year, month, day, hour) {
  const guess = Date.UTC(year, month - 1, day, hour);
  const p = zonedParts(new Date(guess));
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - guess;
  return new Date(guess - offset);
}

// Janela mais recente já iniciada hoje (dias úteis), ou null antes das 08h / fim de semana.
export function currentB3Slot(now = new Date()) {
  const p = zonedParts(now);
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return null;
  const started = B3_SLOTS.filter((h) => p.hour >= h);
  if (!started.length) return null;
  const hour = started[started.length - 1];
  const pad = (n) => String(n).padStart(2, '0');
  return {
    label: `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(hour)}h`,
    start: zonedTimeToDate(p.year, p.month, p.day, hour),
  };
}

function lastB3Attempt(previous) {
  const times = [previous?.b3AttemptAt, previous?.lastAttemptAt, previous?.updatedAt]
    .map((v) => Date.parse(v))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

// ---------- Provedores ----------

async function fetchYahoo(symbol, name) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`;
  const data = await getJson(url, {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
  });
  const meta = data?.chart?.result?.[0]?.meta ?? {};
  const price = num(meta.regularMarketPrice);
  const previousClose = num(meta.chartPreviousClose ?? meta.previousClose);
  if (price === null || previousClose === null || previousClose === 0) throw new Error('cotação inválida');
  return {
    symbol,
    name,
    price,
    changePercent: ((price - previousClose) / previousClose) * 100,
    marketTime: meta.regularMarketTime ?? null,
    stale: false,
  };
}

async function fetchBrapi(symbol, name) {
  if (!BRAPI_TOKEN) throw new Error('BRAPI_TOKEN ausente');
  const data = await getJson(`https://brapi.dev/api/quote/${encodeURIComponent(symbol)}`, {
    headers: { Authorization: `Bearer ${BRAPI_TOKEN}`, accept: 'application/json' },
  });
  const q = data?.results?.[0];
  const price = num(q?.regularMarketPrice);
  const changePercent = num(q?.regularMarketChangePercent);
  if (price === null || changePercent === null) throw new Error('cotação inválida');
  return { symbol, name: q?.shortName ?? name, price, changePercent, marketTime: q?.regularMarketTime ?? null };
}

// ---------- Câmbio (Yahoo, sem token: atualiza em toda execução) ----------

async function updateFX() {
  const previous = await readPrevious('fx.json');

  try {
    const [usd, eur] = await Promise.all([
      fetchYahoo('BRL=X', 'USD/BRL'),
      fetchYahoo('EURBRL=X', 'EUR/BRL'),
    ]);

    await writeJson('fx.json', {
      status: 'ok',
      updatedAt: nowIso(),
      source: 'Yahoo Finance FX via GitHub Actions',
      schedule: 'a cada execução do workflow (dias úteis, 08h–18h) · America/Sao_Paulo',
      USDBRL: {
        bid: usd.price,
        pctChange: usd.changePercent,
        timestamp: usd.marketTime,
      },
      EURBRL: {
        bid: eur.price,
        pctChange: eur.changePercent,
        timestamp: eur.marketTime,
      },
    });
    console.log('[FX] Dólar e Euro atualizados via Yahoo Finance.');
  } catch (error) {
    console.error(`[FX] ${error.message}`);
    if (previous?.USDBRL && previous?.EURBRL) {
      await writeJson('fx.json', {
        ...previous,
        status: 'stale',
        lastAttemptAt: nowIso(),
        warning: 'Falha temporária na atualização do câmbio; mantido o último dado válido.',
      });
      return;
    }

    await writeJson('fx.json', {
      status: 'error',
      updatedAt: nowIso(),
      source: 'Yahoo Finance FX via GitHub Actions',
      USDBRL: null,
      EURBRL: null,
      error: error.message,
    });
  }
}

// ---------- B3 (BRAPI com cota controlada; fallback Yahoo) ----------

function decideB3(previous) {
  if (!previous) return { run: true, useBrapi: B3_MODE !== 'off', reason: 'sem arquivo inicial' };
  if (B3_MODE === 'force') return { run: true, useBrapi: true, reason: 'atualização forçada' };
  if (B3_MODE === 'off') return { run: false, reason: 'B3_MODE=off' };

  const slot = currentB3Slot();
  if (!slot) return { run: false, reason: 'fora das janelas da B3 (antes das 08h ou fim de semana)' };
  const last = lastB3Attempt(previous);
  if (last !== null && last >= slot.start.getTime()) {
    return { run: false, reason: `janela ${slot.label} já atendida` };
  }
  return { run: true, useBrapi: true, reason: `janela ${slot.label} pendente`, slot: slot.label };
}

async function updateB3() {
  const previous = await readPrevious('brapi.json');
  const decision = decideB3(previous);
  console.log(`[B3] ${decision.run ? 'Atualizando' : 'Sem atualização'}: ${decision.reason}.`);
  if (!decision.run) {
    await setOutput('b3_ran', 'false');
    return;
  }
  await setOutput('b3_ran', 'true');

  const attemptAt = nowIso();
  const stocks = [];
  let ibovespa = null;
  let source = 'BRAPI';
  const errors = [];
  let brapiCalls = 0;

  if (decision.useBrapi && BRAPI_TOKEN) {
    for (const [symbol,, name] of [...B3, ['^BVSP', null, 'Ibovespa']]) {
      try {
        brapiCalls += 1;
        const quote = await fetchBrapi(symbol, name);
        if (symbol === '^BVSP') ibovespa = quote; else stocks.push(quote);
      } catch (e) {
        errors.push(`${symbol}: ${e.message}`);
        if (BRAPI_FATAL_STATUS.has(e.status)) {
          console.error(`[B3] BRAPI respondeu ${e.message}; interrompendo para não consumir mais requisições.`);
          break;
        }
      }
      await sleep(150);
    }
  } else if (decision.useBrapi && !BRAPI_TOKEN) {
    errors.push('BRAPI_TOKEN não configurado');
  }
  console.log(`[B3] Requisições BRAPI nesta execução: ${brapiCalls}.`);

  if (!decision.useBrapi || errors.length || stocks.length !== B3.length || !ibovespa) {
    source = decision.useBrapi ? 'Yahoo Finance fallback (BRAPI indisponível)' : 'Yahoo Finance bootstrap';
    if (errors.length) console.error('[B3] Falhas BRAPI:', errors.join(' | '));
    stocks.length = 0;
    ibovespa = null;
    errors.length = 0;
    for (const [symbol, yahoo, name] of B3) {
      try { stocks.push(await fetchYahoo(yahoo, name).then((q) => ({ ...q, symbol }))); }
      catch (e) { errors.push(`${symbol}: ${e.message}`); }
      await sleep(150);
    }
    try { ibovespa = await fetchYahoo('^BVSP', 'Ibovespa'); }
    catch (e) { errors.push(`^BVSP: ${e.message}`); }
  }

  if (stocks.length === B3.length && ibovespa && !errors.length) {
    await writeJson('brapi.json', {
      status: source === 'BRAPI' ? 'ok' : 'fallback',
      updatedAt: nowIso(),
      b3AttemptAt: attemptAt,
      b3Slot: decision.slot ?? null,
      source,
      schedule: 'uma vez por janela: 08h / 12h / 16h (dias úteis) · America/Sao_Paulo',
      stocks,
      ibovespa,
    });
    return;
  }

  console.error('[B3] Falhas:', errors.join(' | '));
  if (previous) {
    await writeJson('brapi.json', {
      ...previous,
      status: 'stale',
      lastAttemptAt: attemptAt,
      b3AttemptAt: attemptAt,
      warning: 'Falha na atualização; mantido o último dado válido.',
    });
  }
}

// ---------- Mercado global (Yahoo) ----------

async function updateGlobal() {
  const previous = await readPrevious('global.json');
  const old = new Map((previous?.stocks ?? []).map((s) => [s.symbol, s]));
  const stocks = [];
  let failures = 0;

  for (const [symbol, name] of GLOBAL) {
    try { stocks.push(await fetchYahoo(symbol, name)); }
    catch (e) {
      failures += 1;
      const prev = old.get(symbol);
      if (prev) stocks.push({ ...prev, stale: true });
      console.error(`[GLOBAL] ${symbol}: ${e.message}`);
    }
    await sleep(150);
  }

  if (!stocks.length && previous) {
    await writeJson('global.json', { ...previous, status: 'stale', lastAttemptAt: nowIso() });
    return;
  }

  await writeJson('global.json', {
    status: failures === 0 ? 'ok' : 'stale',
    updatedAt: failures === 0 ? nowIso() : previous?.updatedAt ?? nowIso(),
    lastAttemptAt: nowIso(),
    source: 'Yahoo Finance chart',
    stocks,
  });
}

if (process.env.MARKET_DATA_NO_RUN !== 'true') {
  await updateFX();
  await updateB3();
  await updateGlobal();
}
