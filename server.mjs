import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_FILE = path.join(__dirname, 'index.html');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const CACHE_TTL_MS = 5 * 60 * 1000;

const GAME_RULES = {
  dlt: { mainCount: 5, mainMax: 35, specCount: 2, specMax: 12 },
  ssq: { mainCount: 6, mainMax: 33, specCount: 1, specMax: 16 }
};

const cache = {
  dlt: { ts: 0, source: null, draws: null },
  ssq: { ts: 0, source: null, draws: null }
};

function validateAndNormalizeDraws(draws, gameId) {
  const rule = GAME_RULES[gameId];
  const dedup = new Map();
  for (const item of draws) {
    if (!item || !/^\d{5,8}$/.test(String(item.issue || ''))) continue;
    const date = String(item.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const main = Array.isArray(item.main) ? item.main.map(Number) : [];
    const spec = Array.isArray(item.spec) ? item.spec.map(Number) : [];
    const mSet = new Set(main);
    const sSet = new Set(spec);
    if (
      mSet.size !== rule.mainCount ||
      sSet.size !== rule.specCount ||
      main.some(n => !Number.isInteger(n) || n < 1 || n > rule.mainMax) ||
      spec.some(n => !Number.isInteger(n) || n < 1 || n > rule.specMax)
    ) {
      continue;
    }
    dedup.set(String(item.issue), {
      issue: String(item.issue),
      date,
      main: [...mSet].sort((a, b) => a - b),
      spec: [...sSet].sort((a, b) => a - b)
    });
  }
  return [...dedup.values()].sort((a, b) => Number(a.issue) - Number(b.issue));
}

async function fetchWithTimeout(url, headers = {}, timeoutMs = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
        Accept: 'application/json, text/html, */*',
        ...headers
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseSinaTrendHtml(html, gameId) {
  const blocks = html.match(/<div class="issue">[\s\S]*?<\/div>/g) || [];
  const raw = [];
  for (const b of blocks) {
    const issueM = b.match(/class="issue-no"[^>]*>\s*(\d{5,8})\s*</);
    const dateM = b.match(/class="time"[^>]*>\s*(\d{4}-\d{2}-\d{2})/);
    const reds = [...b.matchAll(/class="red-ball"[^>]*>\s*(\d{1,2})\s*</g)].map(m => Number(m[1]));
    const blues = [...b.matchAll(/class="blue-ball"[^>]*>\s*(\d{1,2})\s*</g)].map(m => Number(m[1]));
    if (issueM && dateM && reds.length && blues.length) {
      raw.push({ issue: issueM[1], date: dateM[1], main: reds, spec: blues });
    }
  }
  return validateAndNormalizeDraws(raw, gameId);
}

async function fetchFromSina(gameId) {
  const url = `https://lotto.sina.cn/viewlt/trend?lottoType=${gameId}&actionType=chzs`;
  const html = await fetchWithTimeout(url, { Referer: 'https://lotto.sina.cn/' });
  const draws = parseSinaTrendHtml(html, gameId);
  if (draws.length === 0) throw new Error('Sina trend returned empty dataset');
  return { source: 'sina-trend', draws };
}

async function fetchDltFromSporttery(count) {
  const url = `https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry?gameNo=85&provinceId=0&pageSize=${count}&isVerify=1&pageNo=1`;
  const text = await fetchWithTimeout(url, {
    Origin: 'https://static.sporttery.cn',
    Referer: 'https://static.sporttery.cn/'
  });
  const data = JSON.parse(text);
  const list = data?.value?.list || [];
  const raw = list.map(item => {
    const nums = String(item.lotteryDrawResult || '').trim().split(/\s+/).map(Number);
    return {
      issue: String(item.lotteryDrawNum || ''),
      date: String(item.lotteryDrawTime || '').slice(0, 10),
      main: nums.slice(0, 5),
      spec: nums.slice(5, 7)
    };
  });
  const draws = validateAndNormalizeDraws(raw, 'dlt');
  if (draws.length === 0) throw new Error('Sporttery API returned empty dataset');
  return { source: 'sporttery-api', draws };
}

async function fetchDltFromFjtc() {
  const url = 'https://www.fjtc.com.cn/node_309522.htm?gameType=dlt';
  const html = await fetchWithTimeout(url, { Referer: 'https://www.fjtc.com.cn/' });
  const rows = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  const raw = [];
  for (const row of rows) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, '').trim());
    if (cells.length >= 9 && /^\d{5}$/.test(cells[0]) && /^\d{4}-\d{2}-\d{2}$/.test(cells[1])) {
      raw.push({
        issue: cells[0],
        date: cells[1],
        main: cells.slice(2, 7).map(Number),
        spec: cells.slice(7, 9).map(Number)
      });
    }
  }
  const draws = validateAndNormalizeDraws(raw, 'dlt');
  if (draws.length === 0) throw new Error('FJTC HTML returned empty dataset');
  return { source: 'fjtc-html', draws };
}

async function fetchSsqFromCwl(count) {
  const url = `https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice?name=ssq&pageNo=1&pageSize=${count}&systemType=PC`;
  const text = await fetchWithTimeout(url, {
    Referer: 'https://www.cwl.gov.cn/ygkj/wqkjgg/ssq/'
  });
  const data = JSON.parse(text);
  const list = data?.result || [];
  const raw = list.map(item => ({
    issue: String(item.code || ''),
    date: (String(item.date || '').match(/\d{4}-\d{2}-\d{2}/) || [''])[0],
    main: String(item.red || '').split(',').map(Number),
    spec: [Number(item.blue)]
  }));
  const draws = validateAndNormalizeDraws(raw, 'ssq');
  if (draws.length === 0) throw new Error('CWL API returned empty dataset');
  return { source: 'cwl-api', draws };
}

async function fetchLatestGame(gameId, count, force = false) {
  const now = Date.now();
  const entry = cache[gameId];
  if (!force && entry.draws && now - entry.ts < CACHE_TTL_MS) {
    return {
      source: entry.source,
      cached: true,
      draws: entry.draws.slice(-count)
    };
  }

  const attempts = gameId === 'dlt'
    ? [() => fetchFromSina('dlt'), () => fetchDltFromSporttery(count), () => fetchDltFromFjtc()]
    : [() => fetchFromSina('ssq'), () => fetchSsqFromCwl(count)];

  const errors = [];
  for (const fn of attempts) {
    try {
      const res = await fn();
      cache[gameId] = { ts: now, source: res.source, draws: res.draws };
      return {
        source: res.source,
        cached: false,
        draws: res.draws.slice(-count)
      };
    } catch (err) {
      errors.push(err?.message || String(err));
    }
  }
  throw new Error(`${gameId} upstream failed: ${errors.join(' | ')}`);
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      return res.end();
    }

    if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
      const html = await fs.readFile(INDEX_FILE, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      return res.end(html);
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/latest') {
      const gameParam = (reqUrl.searchParams.get('game') || 'all').toLowerCase();
      const count = Math.max(1, Math.min(100, Number(reqUrl.searchParams.get('count') || 30) || 30));
      const force = reqUrl.searchParams.get('force') === '1';

      if (!['dlt', 'ssq', 'all'].includes(gameParam)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid game parameter (use dlt, ssq, or all)' });
      }

      const targets = gameParam === 'all' ? ['dlt', 'ssq'] : [gameParam];
      const payload = { ok: true, updatedAt: new Date().toISOString(), sources: {} };

      const settled = await Promise.allSettled(targets.map(g => fetchLatestGame(g, count, force)));
      let anySuccess = false;
      const errors = [];

      targets.forEach((g, idx) => {
        const outcome = settled[idx];
        if (outcome.status === 'fulfilled') {
          anySuccess = true;
          payload[g] = outcome.value.draws;
          payload.sources[g] = outcome.value.source;
        } else {
          errors.push(outcome.reason?.message || String(outcome.reason));
        }
      });

      if (!anySuccess) {
        return sendJson(res, 502, { ok: false, error: errors.join('; ') });
      }
      if (errors.length) payload.warnings = errors;
      return sendJson(res, 200, payload);
    }

    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, now: new Date().toISOString() });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || 'Internal Server Error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`数理彩研服务已启动: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/`);
});
