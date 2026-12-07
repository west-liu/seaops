// SeaOps · 知乎 OAuth 登录后端（零依赖，Node >= 18）
// 只做三件事：发起授权、换 token、报登录态。静态页面由 nginx 直接托管。
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 8099);
const APP_ID = process.env.ZHIHU_APP_ID || '';
const APP_KEY = process.env.ZHIHU_APP_KEY || '';
const REDIRECT_URI = process.env.ZHIHU_REDIRECT_URI || '';
const ACCESS_SECRET = process.env.ZHIHU_ACCESS_SECRET || '';
const BASE_PATH = process.env.BASE_PATH || '/seaops';
const COOKIE = 'seaops_sid';

const sessions = new Map();      // sid -> {token, exp, createdAt}
const pendingStates = new Map(); // state -> createdAt

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
};

const redirect = (res, to, extraHeaders = {}) => {
  res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
};

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  raw.split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function currentSession(req) {
  const sid = parseCookies(req)[COOKIE];
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (s.exp && Date.now() > s.exp) { sessions.delete(sid); return null; }
  return { sid, ...s };
}

async function formPost(url, fields) {
  const body = new URLSearchParams(fields).toString();
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  return { status: r.status, data };
}

async function zhihuGet(path, token, query = {}) {
  const u = new URL('https://developer.zhihu.com' + path);
  Object.entries(query).forEach(([k, v]) => u.searchParams.set(k, v));
  const headers = {
    'Authorization': 'Bearer ' + ACCESS_SECRET,
    'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
    'Content-Type': 'application/json',
  };
  if (token) headers['X-OAuth-Token'] = token;
  const r = await fetch(u, { headers });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  return { status: r.status, data };
}

async function zhihuProfile(token) {
  // 知乎开放平台 /user：拿昵称与头像（OAuth token 即可，不需要 Access Secret）
  for (const base of ['https://openapi.zhihu.com', 'https://developer.zhihu.com']) {
    try {
      const r = await fetch(base + '/user', {
        headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
      });
      if (!r.ok) continue;
      const j = await r.json();
      const u = j && (j.data || j);
      if (!u) continue;
      const name = typeof u.fullname === 'string' && u.fullname.trim() ? u.fullname.trim() : '';
      const avatar = typeof u.avatar_path === 'string' && u.avatar_path ? u.avatar_path : '';
      if (name || avatar) return { name, avatar };
    } catch (e) { /* 换下一个域名 */ }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  // 健康检查
  if (p === BASE_PATH + '/api/health') {
    return json(res, 200, {
      ok: true,
      configured: Boolean(APP_ID && APP_KEY && REDIRECT_URI),
      accessSecret: Boolean(ACCESS_SECRET),
      sessions: sessions.size,
    });
  }

  // 发起授权
  if (p === BASE_PATH + '/auth/zhihu/start') {
    if (!APP_ID || !REDIRECT_URI) return json(res, 500, { error: 'oauth_not_configured' });
    const state = crypto.randomBytes(16).toString('hex');
    pendingStates.set(state, Date.now());
    const u = new URL('https://openapi.zhihu.com/authorize');
    u.searchParams.set('redirect_uri', REDIRECT_URI);
    u.searchParams.set('app_id', APP_ID);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', state);
    return redirect(res, u.toString());
  }

  // 授权回调：知乎实测回 authorization_code，兼容 code
  if (p === BASE_PATH + '/auth/zhihu/callback') {
    const code = url.searchParams.get('authorization_code') || url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code) {
      return redirect(res, BASE_PATH + '/?zh=error');
    }
    // 知乎当前不保证回传 state：回了就校验，没回只记日志
    if (state) {
      const seen = pendingStates.get(state);
      if (!seen || Date.now() - seen > 10 * 60 * 1000) {
        return redirect(res, BASE_PATH + '/?zh=expired');
      }
      pendingStates.delete(state);
    }
    let result;
    try {
      result = await formPost('https://openapi.zhihu.com/access_token', {
        app_id: APP_ID,
        app_key: APP_KEY,
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT_URI,
        code,
      });
    } catch (e) {
      console.error('[zhihu] token exchange failed', e.message);
      return redirect(res, BASE_PATH + '/?zh=fail');
    }
    const d = result.data || {};
    if (!d.access_token) {
      console.error('[zhihu] token exchange rejected', result.status, JSON.stringify(d).slice(0, 300));
      return redirect(res, BASE_PATH + '/?zh=fail');
    }
    const sid = crypto.randomBytes(24).toString('hex');
    const ttl = Math.max(300, Number(d.expires_in || 3600)) * 1000;
    let prof = null;
    try { prof = await zhihuProfile(d.access_token); } catch (e) { prof = null; }
    sessions.set(sid, { token: d.access_token, exp: Date.now() + ttl, createdAt: Date.now(),
      name: (prof && prof.name) || '', avatar: (prof && prof.avatar) || '' });
    return redirect(res, BASE_PATH + '/?zh=ok', {
      'Set-Cookie': `${COOKIE}=${sid}; Path=${BASE_PATH}/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttl / 1000)}`,
    });
  }

  // 退出
  if (p === BASE_PATH + '/auth/logout') {
    const s = currentSession(req);
    if (s) sessions.delete(s.sid);
    return redirect(res, BASE_PATH + '/', {
      'Set-Cookie': `${COOKIE}=; Path=${BASE_PATH}/; HttpOnly; SameSite=Lax; Max-Age=0`,
    });
  }

  // 登录态
  if (p === BASE_PATH + '/api/zhihu/me') {
    const s = currentSession(req);
    if (!s) return json(res, 200, { loggedIn: false });
    const out = {
      loggedIn: true,
      name: s.name || '知乎账号',
      avatarUrl: s.avatar || '',
      expiresIn: Math.max(0, Math.floor((s.exp - Date.now()) / 1000)),
      note: ACCESS_SECRET ? '已授权，可读取创作与收藏' : '已授权（仅登录态，未配置数据密钥）',
    };
    if (ACCESS_SECRET) {
      try {
        const [contents, favs] = await Promise.all([
          zhihuGet('/api/v1/user/contents', s.token, { ContentType: 'all', Limit: '1' }),
          zhihuGet('/api/v1/user/favlists', s.token, { Limit: '1' }),
        ]);
        const cTotal = contents.data?.Data?.Paging?.Totals;
        const fTotal = Array.isArray(favs.data?.Data?.Items) ? favs.data.Data.Items.length : null;
        out.stats = {
          contents: Number.isFinite(cTotal) ? cTotal : null,
          favlists: fTotal,
          code: contents.data?.Code ?? null,
        };
        if (Number.isFinite(cTotal)) out.note = `已授权 · 创作 ${cTotal} 条可读`;
      } catch (e) {
        out.note = '已授权（数据接口暂不可用）';
      }
    }
    return json(res, 200, out);
  }

  json(res, 404, { error: 'not_found' });
});

// 清理过期 state（知乎不回 state 时靠 TTL 兜底）
setInterval(() => {
  const now = Date.now();
  for (const [k, t] of pendingStates) if (now - t > 10 * 60 * 1000) pendingStates.delete(k);
  for (const [k, s] of sessions) if (s.exp && now > s.exp) sessions.delete(k);
}, 60 * 1000).unref();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[seaops-auth] listening on 127.0.0.1:${PORT} configured=${Boolean(APP_ID && APP_KEY && REDIRECT_URI)} secret=${Boolean(ACCESS_SECRET)}`);
});
