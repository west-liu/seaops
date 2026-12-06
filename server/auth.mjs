import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createZhihuResearch, readResearchInput, researchInput } from './zhihu-research.mjs';

const stateCookie = '__Secure-seaops-oauth';
const sessionCookie = '__Secure-seaops-session';
const stateSeconds = 10 * 60;
const sessionSeconds = 8 * 60 * 60;

function randomId() {
  return randomBytes(32).toString('base64url');
}

function readCookie(req, name) {
  const entry = (req.headers.cookie ?? '').split(';').find(
    (part) => part.trimStart().startsWith(name + '='),
  );
  return entry?.trimStart().slice(name.length + 1);
}

export function createAuthServer({ appId, appKey, redirectUri, accessSecret }, request = fetch) {
  if (!appId || !appKey || !redirectUri) {
    throw new Error('Set ZHIHU_OAUTH_APP_ID, ZHIHU_OAUTH_APP_KEY and ZHIHU_OAUTH_REDIRECT_URI.');
  }

  const callback = new URL(redirectUri);
  const callbackSuffix = '/auth/zhihu/callback';
  const localPreview = callback.protocol === 'http:' && callback.hostname === '127.0.0.1';
  if ((callback.protocol !== 'https:' && !localPreview) || !callback.pathname.endsWith(callbackSuffix) ||
      callback.username || callback.password || callback.search || callback.hash ||
      callback.href !== redirectUri) {
    throw new Error('Use an exact HTTPS or local http://127.0.0.1 callback ending in /auth/zhihu/callback.');
  }

  const sitePath = callback.pathname.slice(0, -callbackSuffix.length) + '/';
  const authPath = sitePath + 'auth/';
  const researchPath = authPath + 'zhihu/';
  const research = accessSecret ? createZhihuResearch(accessSecret, request) : null;
  const pending = new Map();
  const sessions = new Map();

  function setCookie(res, name, value, maxAge) {
    res.appendHeader('Set-Cookie',
      `${name}=${value}; Path=${authPath}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`);
  }

  function redirect(res, location) {
    res.writeHead(303, { Location: location }).end();
  }

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  async function getZhihuJson(path, options) {
    const response = await request('https://openapi.zhihu.com' + path, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Zhihu API request failed');
    const result = JSON.parse(await response.text(), (key, value, context) =>
      key === 'uid' && typeof value === 'number' ? context.source : value);
    if (!result || (result.code != null && ![0, 20000].includes(Number(result.code)))) {
      throw new Error('Zhihu API returned an error');
    }
    return result;
  }

  async function finishLogin(req, res, url) {
    const state = url.searchParams.get('state');
    const browserState = readCookie(req, stateCookie);
    const attempt = pending.get(state);
    if (!state || state !== browserState || !attempt || attempt.expiresAt <= Date.now()) {
      return redirect(res, sitePath + '?auth=failed');
    }

    const code = url.searchParams.get('authorization_code') || url.searchParams.get('code');
    if (attempt.exchange && code !== attempt.code) {
      return redirect(res, sitePath + '?auth=failed');
    }

    setCookie(res, stateCookie, '', 0);
    if (!code) {
      pending.delete(state);
      return redirect(res, sitePath + '?auth=failed');
    }

    if (!attempt.exchange) {
      attempt.code = code;
      // A browser can issue the callback twice before the first response arrives.
      attempt.exchange = establishSession(code, readCookie(req, sessionCookie))
        .finally(() => pending.delete(state));
    }
    const sessionId = await attempt.exchange;
    setCookie(res, sessionCookie, sessionId, sessionSeconds);
    redirect(res, sitePath);
  }

  async function establishSession(code, previousSessionId) {
    const tokenResult = await getZhihuJson('/access_token', {
      method: 'POST',
      body: new URLSearchParams({
        app_id: appId, app_key: appKey, redirect_uri: redirectUri,
        grant_type: 'authorization_code', code,
      }),
    });
    const token = tokenResult.access_token ?? tokenResult.data?.access_token;
    if (typeof token !== 'string' || !token) throw new Error('Missing Zhihu access token');

    const profileResult = await getZhihuJson('/user', {
      headers: { Authorization: 'Bearer ' + token },
    });
    const profile = profileResult.data ?? profileResult;
    const hasHashId = typeof profile.hash_id === 'string' && profile.hash_id.trim();
    const hasUid = typeof profile.uid === 'string' && /^[1-9][0-9]*$/.test(profile.uid);
    if (!hasHashId && !hasUid) throw new Error('Missing Zhihu user identity');

    const user = {
      name: typeof profile.fullname === 'string' && profile.fullname.trim() || '知乎用户',
      avatar: typeof profile.avatar_path === 'string' && /^https:\/\//i.test(profile.avatar_path)
        ? profile.avatar_path : '',
    };
    sessions.delete(previousSessionId);
    const sessionId = randomId();
    sessions.set(sessionId, { user, expiresAt: Date.now() + sessionSeconds * 1000 });
    return sessionId;
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let url;
    try {
      url = new URL(req.url, callback.origin);
      if (url.origin !== callback.origin) return json(res, 400, { error: 'Invalid URL' });
    } catch {
      return json(res, 400, { error: 'Invalid URL' });
    }

    if (req.method === 'GET' && url.pathname === authPath + 'zhihu/login') {
      const state = randomId();
      pending.delete(readCookie(req, stateCookie));
      pending.set(state, { expiresAt: Date.now() + stateSeconds * 1000 });
      setCookie(res, stateCookie, state, stateSeconds);
      const authorize = new URL('https://openapi.zhihu.com/authorize');
      authorize.search = new URLSearchParams({
        app_id: appId, redirect_uri: redirectUri, response_type: 'code', state,
      });
      return redirect(res, authorize.href);
    }

    if (req.method === 'GET' && url.pathname === callback.pathname) {
      try {
        return await finishLogin(req, res, url);
      } catch {
        console.error('Zhihu OAuth callback failed while exchanging code or reading profile.');
        return redirect(res, sitePath + '?auth=failed');
      }
    }

    const sessionId = readCookie(req, sessionCookie);
    const session = sessions.get(sessionId);
    const activeSession = session && session.expiresAt > Date.now() ? session : null;
    if (req.method === 'GET' && url.pathname === authPath + 'me') {
      return json(res, 200, {
        user: activeSession?.user ?? null,
        ...(research && { zhihuResearch: true }),
      });
    }

    if (req.method === 'POST' &&
        [researchPath + 'research', researchPath + 'plan'].includes(url.pathname)) {
      if (req.headers.origin !== callback.origin) return json(res, 403, { error: 'Forbidden' });
      if (!research) return json(res, 503, { error: 'Research is not configured' });
      if (!activeSession) return json(res, 401, { error: 'Sign in first' });
      const action = url.pathname.slice(researchPath.length);
      let input;
      try {
        input = researchInput(action, await readResearchInput(req));
      } catch {
        return json(res, 400, { error: 'Invalid request' });
      }
      if (!input) return json(res, 400, { error: 'Invalid request' });

      const now = Date.now();
      const recent = (activeSession.researchRequests ?? []).filter(time => time > now - 60_000);
      if (recent.length >= 6) return json(res, 429, { error: 'Too many requests' });
      activeSession.researchRequests = [...recent, now];
      try {
        return json(res, 200, await research[action](input));
      } catch {
        return json(res, 502, { error: 'Zhihu research request failed' });
      }
    }

    if (req.method === 'POST' && url.pathname === authPath + 'logout') {
      if (req.headers.origin !== callback.origin) return json(res, 403, { error: 'Forbidden' });
      sessions.delete(sessionId);
      pending.delete(readCookie(req, stateCookie));
      setCookie(res, sessionCookie, '', 0);
      setCookie(res, stateCookie, '', 0);
      return res.writeHead(204).end();
    }

    if (localPreview && req.method === 'GET' &&
        (url.pathname === sitePath || url.pathname === sitePath + 'index.html')) {
      try {
        const page = await readFile(new URL('../index.html', import.meta.url));
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      } catch {
        return json(res, 500, { error: 'SeaOps could not load index.html' });
      }
    }

    json(res, 404, { error: 'Not found' });
  });

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const entries of [pending, sessions]) {
      for (const [id, entry] of entries) {
        if (entry.expiresAt <= now) entries.delete(id);
      }
    }
  }, 60_000).unref();
  server.on('close', () => clearInterval(cleanup));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.SEAOPS_AUTH_PORT || 3000);
  createAuthServer({
    appId: process.env.ZHIHU_OAUTH_APP_ID,
    appKey: process.env.ZHIHU_OAUTH_APP_KEY,
    redirectUri: process.env.ZHIHU_OAUTH_REDIRECT_URI,
    accessSecret: process.env.ZHIHU_ACCESS_SECRET,
  }).listen(port, '127.0.0.1', () => console.log(`SeaOps OAuth listening on 127.0.0.1:${port}`));
}
