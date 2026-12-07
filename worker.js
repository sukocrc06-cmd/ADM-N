// ============================================================================
//  FinteLig (ADM-N) — Cloudflare Workers giriş noktası
//  (7 Aralık 2026 — Vercel'den Cloudflare'e taşıma)
//
//  Site finteclub.com.tr/fintelig/ altında yayınlanıyor: ana sitenin Worker'ı
//  (Finteclub reposu, _worker.js) /fintelig isteklerini buraya iletiyor.
//  Bu dosya:
//    1) baştaki /fintelig önekini atar,
//    2) /api/<ad> isteklerini api/ klasöründeki eski Vercel fonksiyonlarına
//       verir (Vercel'in req/res biçimi aşağıdaki küçük adaptörle taklit
//       ediliyor, o dosyalar DEĞİŞMEDİ),
//    3) geri kalan her şeyi statik dosya olarak sunar.
// ============================================================================

import sendEmail from './api/send-email.js';
import deleteUser from './api/delete-user.js';
import refreshLeaderboard from './api/refresh-leaderboard.js';
import settleTrades from './api/settle-trades.js';

const PREFIX = '/fintelig';

const API_ROUTES = {
  'send-email': sendEmail,
  'delete-user': deleteUser,
  'refresh-leaderboard': refreshLeaderboard,
  'settle-trades': settleTrades,
};

// --- Vercel (Node) req/res taklidi ------------------------------------------
async function toVercelReq(request) {
  const url = new URL(request.url);
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  // Ziyaretçinin gerçek IP'si (send-email.js IP başına sınır için x-forwarded-for okuyor)
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) headers['x-forwarded-for'] = ip;

  let body;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const text = await request.text();
    const ct = (headers['content-type'] || '').toLowerCase();
    if (!text) body = undefined;
    else if (ct.includes('application/json')) {
      try { body = JSON.parse(text); } catch (e) { body = text; }
    } else if (ct.includes('application/x-www-form-urlencoded')) {
      body = Object.fromEntries(new URLSearchParams(text));
    } else {
      body = text;
    }
  }
  return {
    method: request.method,
    url: url.pathname + url.search,
    headers,
    query: Object.fromEntries(url.searchParams),
    body,
  };
}

function makeVercelRes() {
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  const state = { status: 200, headers: new Headers(), sent: false };
  const finish = (body) => {
    if (state.sent) return;
    state.sent = true;
    const status = state.status;
    const noBody = status === 204 || status === 304;
    resolve(new Response(noBody ? null : body, { status, headers: state.headers }));
  };
  const res = {
    statusCode: 200,
    setHeader(k, v) { state.headers.set(k, Array.isArray(v) ? v.join(', ') : String(v)); return res; },
    getHeader(k) { return state.headers.get(k); },
    status(code) { state.status = code; res.statusCode = code; return res; },
    json(obj) {
      if (!state.headers.has('Content-Type')) state.headers.set('Content-Type', 'application/json; charset=utf-8');
      finish(JSON.stringify(obj));
      return res;
    },
    send(body) {
      if (body !== null && typeof body === 'object' && !(body instanceof ArrayBuffer) && !(body instanceof Uint8Array)) return res.json(body);
      finish(body == null ? null : body);
      return res;
    },
    end(body) { finish(body == null ? null : body); return res; },
  };
  return { res, done, state };
}

async function runVercelHandler(handler, request) {
  const req = await toVercelReq(request);
  const { res, done, state } = makeVercelRes();
  try {
    await handler(req, res);
  } catch (e) {
    console.error('[api] beklenmeyen hata:', e && e.stack || e);
    if (!state.sent) res.status(500).json({ error: 'internal_error' });
  }
  if (!state.sent) res.end();
  return done;
}

// Cloudflare statik dosya sunucusu "temiz adres" yönlendirmesi yapıyor
// (ör. /admin.html -> /admin, /index.html -> /). Önek atılmış istekte bu
// yönlendirme öneki kaybeder; burada Location başlığına önek geri ekleniyor.
async function serveWithPrefix(env, request, url, assetPath, prefix) {
  url.pathname = assetPath;
  const r = await env.ASSETS.fetch(new Request(url, request));
  const loc = r.headers.get('Location');
  if (r.status >= 300 && r.status < 400 && loc) {
    const l = new URL(loc, url);
    if (l.origin === url.origin && !l.pathname.startsWith(prefix + '/')) {
      const h = new Headers(r.headers);
      h.set('Location', prefix + l.pathname + l.search);
      return new Response(null, { status: r.status, headers: h });
    }
  }
  return r;
}

// --- Yönlendirme -------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let path = url.pathname;

    // /fintelig -> /fintelig/ (göreli dosya yolları doğru çözülsün diye)
    if (path === PREFIX) {
      url.pathname = PREFIX + '/';
      return Response.redirect(url.toString(), 301);
    }
    if (path.startsWith(PREFIX + '/')) path = path.slice(PREFIX.length) || '/';

    const m = path.match(/^\/api\/([a-z0-9-]+?)(?:\.js)?\/?$/i);
    if (m) {
      const handler = API_ROUTES[m[1].toLowerCase()];
      if (!handler) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      return runVercelHandler(handler, request);
    }

    if (path !== url.pathname) return serveWithPrefix(env, request, url, path, PREFIX);
    return env.ASSETS.fetch(request);
  },
};
