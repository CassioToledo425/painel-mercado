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

// Ações ligadas à construção civil e seus insumos. Trocar um papel por outro não muda o consumo
// da BRAPI (1 requisição por papel por janela); cada papel a mais custa +3 requisições por dia.
const B3 = [
  ['VALE3', 'VALE3.SA', 'Vale ON'],
  ['GGBR4', 'GGBR4.SA', 'Gerdau PN'],
  ['PETR4', 'PETR4.SA', 'Petrobras PN'],
  ['ARML3', 'ARML3.SA', 'Armac ON'],
  ['CYRE3', 'CYRE3.SA', 'Cyrela ON'],
  ['MRVE3', 'MRVE3.SA', 'MRV ON'],
];
// Referências globais (Yahoo, sem token). unit define a formatação na tela.
const GLOBAL = [
  ['^GSPC', 'S&P 500', 'pts'],
  ['^IXIC', 'Nasdaq', 'pts'],
  ['DX-Y.NYB', 'Índice Dólar (DXY)', 'pts'],
  ['^TNX', 'Treasury 10 anos', 'pct'],
  ['BZ=F', 'Petróleo Brent (US$/barril)', 'usd'],
  ['HG=F', 'Cobre (US$/lb)', 'usd'],
];
// Séries do dia para os minigráficos (máximo de pontos guardados por série).
const SPARK_MAX_POINTS = 120;
// Expectativas Focus mudam uma vez por semana: o coletor só consulta de novo após este intervalo.
const FOCUS_TTL_HOURS = 6;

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
  // b3AttemptAt marca só as tentativas da janela (BRAPI). Atualizações feitas por outro motivo
  // (lista nova de ativos via Yahoo) não contam como janela atendida.
  if (previous?.b3AttemptAt) {
    const t = Date.parse(previous.b3AttemptAt);
    return Number.isFinite(t) ? t : null;
  }
  const times = [previous?.lastAttemptAt, previous?.updatedAt]
    .map((v) => Date.parse(v))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

// ---------- Provedores ----------

// Reduz a série a no máximo maxPoints pontos, preservando o último.
function downsample(points, maxPoints = SPARK_MAX_POINTS) {
  if (points.length <= maxPoints) return points;
  const step = points.length / maxPoints;
  const out = [];
  for (let i = 0; i < maxPoints - 1; i += 1) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

// Consulta o gráfico do dia no Yahoo. Uma única requisição devolve a cotação atual,
// a série intradiária (para os minigráficos) e o horário de pregão do dia.
async function fetchYahooChart(symbol, name) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d`;
  const data = await getJson(url, {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
  });
  const result = data?.chart?.result?.[0] ?? {};
  const meta = result.meta ?? {};
  const price = num(meta.regularMarketPrice);
  const previousClose = num(meta.chartPreviousClose ?? meta.previousClose);
  if (price === null || previousClose === null || previousClose === 0) throw new Error('cotação inválida');

  const stamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  // O Yahoo devolve 0 ou null em intervalos sem negócio e às vezes repete o último horário:
  // descarta esses pontos (nunca são cotações reais) e mantém um ponto por horário.
  const byTime = new Map();
  stamps.forEach((t, i) => {
    const v = num(closes[i]);
    if (Number.isFinite(t) && v !== null && v > 0) byTime.set(t, Number(v.toFixed(4)));
  });
  const series = downsample([...byTime.entries()].sort((x, y) => x[0] - y[0]));
  const regular = meta.currentTradingPeriod?.regular ?? null;

  return {
    quote: {
      symbol,
      name,
      price,
      changePercent: ((price - previousClose) / previousClose) * 100,
      marketTime: meta.regularMarketTime ?? null,
      stale: false,
    },
    previousClose,
    series,
    session: regular && Number.isFinite(regular.start) && Number.isFinite(regular.end)
      ? { start: regular.start, end: regular.end }
      : null,
  };
}

async function fetchYahoo(symbol, name) {
  return (await fetchYahooChart(symbol, name)).quote;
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

// Ibovespa a cada execução pelo Yahoo (sem token), com a série do dia de Dólar, Euro e Ibovespa
// para os minigráficos e o horário de pregão da B3. Não consome BRAPI.
async function updateIntraday(fxCharts) {
  const previous = await readPrevious('intraday.json');
  let ibov = null;
  try {
    ibov = await fetchYahooChart('^BVSP', 'Ibovespa');
  } catch (error) {
    console.error(`[INTRADAY] Ibovespa: ${error.message}`);
  }

  const pack = (chart) => chart && {
    price: chart.quote.price,
    changePercent: chart.quote.changePercent,
    previousClose: chart.previousClose,
    marketTime: chart.quote.marketTime,
    points: chart.series,
  };

  const series = {
    USDBRL: pack(fxCharts?.usd) ?? previous?.series?.USDBRL ?? null,
    EURBRL: pack(fxCharts?.eur) ?? previous?.series?.EURBRL ?? null,
    IBOV: pack(ibov) ?? previous?.series?.IBOV ?? null,
  };
  const failed = !fxCharts || !ibov;
  if (failed && !previous) {
    if (!series.IBOV && !series.USDBRL) return;
  }

  await writeJson('intraday.json', {
    status: failed ? 'stale' : 'ok',
    updatedAt: failed ? previous?.updatedAt ?? nowIso() : nowIso(),
    lastAttemptAt: nowIso(),
    source: 'Yahoo Finance chart (5 min) via GitHub Actions',
    b3Session: ibov?.session ?? previous?.b3Session ?? null,
    series,
  });
  console.log(`[INTRADAY] ${failed ? 'Parcial (mantido último dado válido onde faltou)' : 'Ibovespa e séries do dia atualizados'}.`);
}

async function updateFX() {
  const previous = await readPrevious('fx.json');

  try {
    const [usdChart, eurChart] = await Promise.all([
      fetchYahooChart('BRL=X', 'USD/BRL'),
      fetchYahooChart('EURBRL=X', 'EUR/BRL'),
    ]);
    const usd = usdChart.quote;
    const eur = eurChart.quote;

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
    return { usd: usdChart, eur: eurChart };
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
  const slot = B3_MODE === 'auto' ? currentB3Slot() : null;
  const last = lastB3Attempt(previous);
  if (slot && !(last !== null && last >= slot.start.getTime())) {
    return { run: true, useBrapi: true, reason: `janela ${slot.label} pendente`, slot: slot.label };
  }

  // Lista de ativos mudou: atualiza já pelo Yahoo, sem gastar BRAPI e sem dar a janela por atendida.
  const current = (previous.stocks ?? []).map((s) => s.symbol).join(',');
  const configured = B3.map(([symbol]) => symbol).join(',');
  if (current !== configured) {
    return { run: true, useBrapi: false, listChanged: true, reason: 'lista de ativos alterada (Yahoo, sem BRAPI)' };
  }

  if (B3_MODE === 'off') return { run: false, reason: 'B3_MODE=off' };
  if (!slot) return { run: false, reason: 'fora das janelas da B3 (antes das 08h ou fim de semana)' };
  return { run: false, reason: `janela ${slot.label} já atendida` };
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
    source = decision.useBrapi
      ? 'Yahoo Finance fallback (BRAPI indisponível)'
      : decision.listChanged ? 'Yahoo Finance (lista de ativos nova)' : 'Yahoo Finance bootstrap';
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
      // Só uma tentativa na BRAPI conta como janela atendida.
      b3AttemptAt: decision.useBrapi ? attemptAt : previous?.b3AttemptAt ?? null,
      b3Slot: decision.useBrapi ? decision.slot ?? null : previous?.b3Slot ?? null,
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
      b3AttemptAt: decision.useBrapi ? attemptAt : previous?.b3AttemptAt ?? null,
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

  for (const [symbol, name, unit] of GLOBAL) {
    try { stocks.push({ ...(await fetchYahoo(symbol, name)), unit }); }
    catch (e) {
      failures += 1;
      const prev = old.get(symbol);
      // Sem dado anterior, a linha aparece como indisponível (nunca com valor inventado).
      stocks.push(prev ? { ...prev, name, unit, stale: true } : { symbol, name, unit, price: null, changePercent: null, stale: true, unavailable: true });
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

// ---------- Expectativas Focus (BCB, sem token; semanal) ----------

async function fetchFocus(indicator, year) {
  const filter = encodeURIComponent(`Indicador eq '${indicator}' and DataReferencia eq '${year}' and baseCalculo eq 0`);
  const url = `https://olinda.bcb.gov.br/olinda/servico/Expectativas/versao/v1/odata/ExpectativasMercadoAnuais?$top=1&$filter=${filter}&$orderby=Data%20desc&$format=json&$select=Indicador,Data,DataReferencia,Mediana`;
  const data = await getJson(url, { headers: { accept: 'application/json' } });
  const row = data?.value?.[0];
  const median = num(row?.Mediana);
  if (median === null) throw new Error(`Focus ${indicator} ${year} sem mediana`);
  return { median, surveyDate: row.Data, year: String(year) };
}

async function updateFocus() {
  const previous = await readPrevious('focus.json');
  const age = (Date.now() - Date.parse(previous?.updatedAt)) / 3600000;
  if (previous?.status === 'ok' && Number.isFinite(age) && age < FOCUS_TTL_HOURS) {
    console.log('[FOCUS] Sem atualização: consultado há menos de 6 horas.');
    return;
  }

  // A partir de outubro o ano corrente já está praticamente definido: mostra o ano seguinte.
  const p = zonedParts(new Date());
  const year = p.month >= 10 ? p.year + 1 : p.year;
  try {
    const [selic, ipca] = await Promise.all([fetchFocus('Selic', year), fetchFocus('IPCA', year)]);
    await writeJson('focus.json', {
      status: 'ok',
      updatedAt: nowIso(),
      source: 'BCB Boletim Focus (mediana, ExpectativasMercadoAnuais)',
      year: String(year),
      selic,
      ipca,
    });
    console.log(`[FOCUS] Selic ${year}: ${selic.median} | IPCA ${year}: ${ipca.median} (pesquisa ${ipca.surveyDate}).`);
  } catch (error) {
    console.error(`[FOCUS] ${error.message}`);
    if (previous) await writeJson('focus.json', { ...previous, status: 'stale', lastAttemptAt: nowIso() });
  }
}

if (process.env.MARKET_DATA_NO_RUN !== 'true') {
  const fxCharts = await updateFX();
  await updateIntraday(fxCharts);
  await updateB3();
  await updateGlobal();
  await updateFocus();
}
