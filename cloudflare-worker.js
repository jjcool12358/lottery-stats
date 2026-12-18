const GAME_RULES = {
  dlt: { positional: false, minNum: 1, mainCount: 5, mainMax: 35, specCount: 2, specMax: 12 },
  ssq: { positional: false, minNum: 1, mainCount: 6, mainMax: 33, specCount: 1, specMax: 16 },
  p3: { positional: true, minNum: 0, mainCount: 3, mainMax: 9, specCount: 0, specMax: 0 },
  p5: { positional: true, minNum: 0, mainCount: 5, mainMax: 9, specCount: 0, specMax: 0 }
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function validateAndNormalizeDraws(draws, gameId) {
  const rule = GAME_RULES[gameId];
  if (!rule) return [];
  const dedup = new Map();
  for (const item of draws) {
    if (!item || !/^\d{5,8}$/.test(String(item.issue || ''))) continue;
    const date = String(item.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const main = Array.isArray(item.main) ? item.main.map(Number) : [];
    const spec = Array.isArray(item.spec) ? item.spec.map(Number) : [];

    if (rule.positional) {
      if (
        main.length !== rule.mainCount ||
        main.some(n => !Number.isInteger(n) || n < rule.minNum || n > rule.mainMax)
      ) {
        continue;
      }
      dedup.set(String(item.issue), {
        issue: String(item.issue),
        date,
        main,
        spec: []
      });
      continue;
    }

    const mSet = new Set(main);
    const sSet = new Set(spec);
    if (
      mSet.size !== rule.mainCount ||
      sSet.size !== rule.specCount ||
      main.some(n => !Number.isInteger(n) || n < rule.minNum || n > rule.mainMax) ||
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

function parseSinaTrendHtml(html, gameId) {
  const rule = GAME_RULES[gameId];
  const blocks = html.match(/<div class="issue">[\s\S]*?<\/div>/g) || [];
  const raw = [];
  for (const b of blocks) {
    const issueM = b.match(/class="issue-no"[^>]*>\s*(\d{5,8})\s*</);
    const dateM = b.match(/class="time"[^>]*>\s*(\d{4}-\d{2}-\d{2})/);
    const reds = [...b.matchAll(/class="red-ball"[^>]*>\s*(\d{1,2})\s*</g)].map(m => Number(m[1]));
    const blues = [...b.matchAll(/class="blue-ball"[^>]*>\s*(\d{1,2})\s*</g)].map(m => Number(m[1]));
    if (issueM && dateM && reds.length && (rule.specCount === 0 || blues.length)) {
      raw.push({
        issue: issueM[1],
        date: dateM[1],
        main: reds,
        spec: rule.specCount === 0 ? [] : blues
      });
    }
  }
  return validateAndNormalizeDraws(raw, gameId);
}

async function fetchText(url, headers = {}) {
  const res = await fetch(url, {
    cf: { cacheTtl: 300, cacheEverything: true },
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      Accept: 'application/json, text/html, */*',
      ...headers
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function fetchFromSina(gameId) {
  const html = await fetchText(`https://lotto.sina.cn/viewlt/trend?lottoType=${gameId}&actionType=chzs`, {
    Referer: 'https://lotto.sina.cn/'
  });
  const draws = parseSinaTrendHtml(html, gameId);
  if (!draws.length) throw new Error(`Sina ${gameId} empty`);
  return { source: 'sina-trend', draws };
}

const HUINIAO_TYPE_MAP = { dlt: 'dlt', ssq: 'ssq', p3: 'pls', p5: 'plw' };

async function fetchFromHuiniao(gameId, count) {
  const htype = HUINIAO_TYPE_MAP[gameId];
  if (!htype) throw new Error(`Unsupported Huiniao game: ${gameId}`);
  const limit = Math.max(10, Math.min(100, Number(count) || 30));
  const text = await fetchText(`https://api.huiniao.top/interface/home/lotteryHistory?type=${htype}&page=1&limit=${limit}&_t=${Date.now()}`);
  const json = JSON.parse(text);
  if (!json || Number(json.code) !== 1) throw new Error(`Huiniao ${gameId} failed`);
  const items = [...(Array.isArray(json.data?.data?.list) ? json.data.data.list : [])];
  if (json.data?.last && typeof json.data.last === 'object') items.unshift(json.data.last);
  const raw = items.map(it => {
    const issue = String(it?.code || '').trim();
    const date = String(it?.day || it?.open_time || '').slice(0, 10);
    if (gameId === 'dlt') {
      return { issue, date, main: [it.one, it.two, it.three, it.four, it.five].map(Number), spec: [it.six, it.seven].map(Number) };
    }
    if (gameId === 'ssq') {
      return { issue, date, main: [it.one, it.two, it.three, it.four, it.five, it.six].map(Number), spec: [it.seven].map(Number) };
    }
    if (gameId === 'p3') {
      return { issue, date, main: [it.one, it.two, it.three].map(Number), spec: [] };
    }
    return { issue, date, main: [it.one, it.two, it.three, it.four, it.five].map(Number), spec: [] };
  });
  const draws = validateAndNormalizeDraws(raw, gameId);
  if (!draws.length) throw new Error(`Huiniao ${gameId} empty`);
  return { source: 'huiniao-api', draws };
}

async function fetchSportteryFallback(gameId, gameNo, count) {
  const rule = GAME_RULES[gameId];
  const text = await fetchText(
    `https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry?gameNo=${gameNo}&provinceId=0&pageSize=${count}&isVerify=1&pageNo=1`,
    { Origin: 'https://static.sporttery.cn', Referer: 'https://static.sporttery.cn/' }
  );
  const data = JSON.parse(text);
  const raw = (data?.value?.list || []).map(item => {
    const nums = String(item.lotteryDrawResult || '').trim().split(/\s+/).filter(Boolean).map(Number);
    return {
      issue: String(item.lotteryDrawNum || ''),
      date: String(item.lotteryDrawTime || '').slice(0, 10),
      main: nums.slice(0, rule.mainCount),
      spec: rule.specCount > 0 ? nums.slice(rule.mainCount, rule.mainCount + rule.specCount) : []
    };
  });
  const draws = validateAndNormalizeDraws(raw, gameId);
  if (!draws.length) throw new Error(`Sporttery ${gameId} empty`);
  return { source: 'sporttery-api', draws };
}

async function fetchDltFallback(count) {
  try {
    return await fetchSportteryFallback('dlt', '85', count);
  } catch {}

  const html = await fetchText('https://www.fjtc.com.cn/node_309522.htm?gameType=dlt', {
    Referer: 'https://www.fjtc.com.cn/'
  });
  const rows = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  const raw = [];
  for (const row of rows) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1].replace(/<[^>]+>/g, '').trim());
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
  if (!draws.length) throw new Error('DLT fallbacks failed');
  return { source: 'fjtc-html', draws };
}

async function fetchSsqFallback(count) {
  const text = await fetchText(
    `https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice?name=ssq&pageNo=1&pageSize=${count}&systemType=PC`,
    { Referer: 'https://www.cwl.gov.cn/ygkj/wqkjgg/ssq/' }
  );
  const data = JSON.parse(text);
  const raw = (data?.result || []).map(item => ({
    issue: String(item.code || ''),
    date: (String(item.date || '').match(/\d{4}-\d{2}-\d{2}/) || [''])[0],
    main: String(item.red || '').split(',').map(Number),
    spec: [Number(item.blue)]
  }));
  const draws = validateAndNormalizeDraws(raw, 'ssq');
  if (!draws.length) throw new Error('SSQ fallback failed');
  return { source: 'cwl-api', draws };
}

async function fetchGame(gameId, count) {
  try {
    const res = await fetchFromSina(gameId);
    return { source: res.source, draws: res.draws.slice(-count) };
  } catch {
    try {
      const res = await fetchFromHuiniao(gameId, count);
      return { source: res.source, draws: res.draws.slice(-count) };
    } catch {
      const res = gameId === 'dlt'
        ? await fetchDltFallback(count)
        : gameId === 'ssq'
          ? await fetchSsqFallback(count)
          : await fetchSportteryFallback(gameId, gameId === 'p3' ? '35' : '350133', count);
      return { source: res.source, draws: res.draws.slice(-count) };
    }
  }
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (url.pathname !== '/' && url.pathname !== '/api/latest') {
      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    }

    const gameParam = (url.searchParams.get('game') || 'all').toLowerCase();
    const count = Math.max(1, Math.min(100, Number(url.searchParams.get('count') || 30) || 30));
    if (!['dlt', 'ssq', 'p3', 'p5', 'all'].includes(gameParam)) {
      return Response.json({ ok: false, error: 'Invalid game parameter' }, { status: 400, headers: CORS_HEADERS });
    }

    const targets = gameParam === 'all' ? ['dlt', 'ssq', 'p3', 'p5'] : [gameParam];
    const settled = await Promise.allSettled(targets.map(g => fetchGame(g, count)));
    const payload = { ok: true, updatedAt: new Date().toISOString(), sources: {} };
    let anyOk = false;
    const warnings = [];

    targets.forEach((g, idx) => {
      if (settled[idx].status === 'fulfilled') {
        anyOk = true;
        payload[g] = settled[idx].value.draws;
        payload.sources[g] = settled[idx].value.source;
      } else {
        warnings.push(settled[idx].reason?.message || String(settled[idx].reason));
      }
    });

    if (!anyOk) {
      return Response.json({ ok: false, error: warnings.join('; ') }, { status: 502, headers: CORS_HEADERS });
    }
    if (warnings.length) payload.warnings = warnings;
    return Response.json(payload, {
      status: 200,
      headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300' }
    });
  }
};
