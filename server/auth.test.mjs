import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createAuthServer } from './auth.mjs';

const publicOrigin = 'https://seaops.example';
const authPath = '/seaops/auth/';
const callbackPath = authPath + 'zhihu/callback';
const config = {
  appId: 'test-id',
  appKey: 'test-key',
  redirectUri: publicOrigin + callbackPath,
};

async function start(t, upstream, serverConfig = config, onRequest) {
  const server = createAuthServer(serverConfig, upstream);
  if (onRequest) server.on('request', onRequest);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (path, options) => fetch(
    'http://127.0.0.1:' + server.address().port + path,
    { redirect: 'manual', ...options },
  );
}

async function beginLogin(browser) {
  const response = await browser(authPath + 'zhihu/login');
  assert.equal(response.status, 303);
  const authorize = new URL(response.headers.get('location'));
  assert.equal(authorize.origin + authorize.pathname, 'https://openapi.zhihu.com/authorize');
  assert.equal(authorize.searchParams.get('app_id'), config.appId);
  assert.equal(authorize.searchParams.get('redirect_uri'), config.redirectUri);
  assert.equal(authorize.searchParams.get('response_type'), 'code');
  assert.equal(authorize.searchParams.has('app_key'), false);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /Path=\/seaops\/auth\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax/);
  const state = authorize.searchParams.get('state');
  assert.ok(state);
  return { state, cookie: cookie.split(';')[0] };
}

test('exchanges the code server-side, exposes basic profile, and logs out', async (t) => {
  const calls = [];
  const browser = await start(t, async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'test-token' });
    return new Response('{"code":20000,"data":{"uid":969570047710216201,"fullname":"测试用户","avatar_path":"https://picx.zhimg.com/a.jpg","email":"private@example.com"}}');
  });
  assert.deepEqual(await (await browser(authPath + 'me')).json(), { user: null });

  const attempt = await beginLogin(browser);
  const headers = { Cookie: attempt.cookie };
  const path = callbackPath + '?authorization_code=test-code&state=' + attempt.state;
  const callback = await browser(path, { headers });
  assert.equal(callback.headers.get('location'), '/seaops/');
  assert.equal(callback.headers.get('cache-control'), 'no-store');
  assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  const cookies = callback.headers.getSetCookie();
  assert.match(cookies[0], /Max-Age=0/);
  assert.match(cookies[1], /^__Secure-seaops-session=[\w-]+; Path=\/seaops\/auth\/; Max-Age=28800; HttpOnly; Secure; SameSite=Lax$/);

  assert.equal(calls[0].url, 'https://openapi.zhihu.com/access_token');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(Object.fromEntries(calls[0].options.body), {
    app_id: config.appId, app_key: config.appKey, redirect_uri: config.redirectUri,
    grant_type: 'authorization_code', code: 'test-code',
  });
  assert.equal(calls[1].url, 'https://openapi.zhihu.com/user');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer test-token');

  const replay = await browser(path, { headers });
  assert.equal(replay.headers.get('location'), '/seaops/?auth=failed');
  assert.equal(calls.length, 2);

  const session = { Cookie: cookies[1].split(';')[0] };
  assert.deepEqual(await (await browser(authPath + 'me', { headers: session })).json(), {
    user: { name: '测试用户', avatar: 'https://picx.zhimg.com/a.jpg' },
  });
  assert.equal((await browser(authPath + 'logout', {
    method: 'POST', headers: { ...session, Origin: 'https://someone-else.example' },
  })).status, 403);
  assert.equal((await browser(authPath + 'logout', {
    method: 'POST', headers: { ...session, Origin: publicOrigin },
  })).status, 204);
  assert.deepEqual(await (await browser(authPath + 'me', { headers: session })).json(), { user: null });
});

test('rejects missing, mismatched, or unbound state before contacting Zhihu', async (t) => {
  let calls = 0;
  const browser = await start(t, async () => {
    calls++;
    return Response.json({});
  });
  const attempt = await beginLogin(browser);
  const path = callbackPath + '?authorization_code=test-code';
  const cases = [
    [path, attempt.cookie],
    [path + '&state=different', attempt.cookie],
    [path + '&state=' + attempt.state, ''],
  ];
  for (const [url, cookie] of cases) {
    const response = await browser(url, { headers: { Cookie: cookie } });
    assert.equal(response.headers.get('location'), '/seaops/?auth=failed');
    assert.equal(response.headers.get('set-cookie'), null);
  }
  assert.equal(calls, 0);
});

test('overlapping callbacks for the same code return the same session', async (t) => {
  const calls = { token: 0, profile: 0 };
  const tokenStarted = Promise.withResolvers();
  const releaseToken = Promise.withResolvers();
  const duplicateReceived = Promise.withResolvers();
  let matchingCallbacks = 0;
  t.after(() => releaseToken.resolve());
  const browser = await start(t, async (url) => {
    if (url.endsWith('/access_token')) {
      calls.token++;
      tokenStarted.resolve();
      await releaseToken.promise;
      return Response.json({ access_token: 'test-token' });
    }
    calls.profile++;
    return Response.json({ hash_id: 'test-user' });
  }, config, (request) => {
    if (request.url.endsWith('authorization_code=valid-code') && ++matchingCallbacks === 2) {
      duplicateReceived.resolve();
    }
  });

  const attempt = await beginLogin(browser);
  const options = { headers: { Cookie: attempt.cookie } };
  const path = callbackPath + '?state=' + attempt.state + '&authorization_code=';
  const first = browser(path + 'valid-code', options);
  await tokenStarted.promise;

  const duplicate = browser(path + 'valid-code', options);
  await duplicateReceived.promise;
  const different = await browser(path + 'different-code', options);
  releaseToken.resolve();
  assert.equal(different.headers.get('location'), '/seaops/?auth=failed');
  const [initial, repeated] = await Promise.all([first, duplicate]);
  assert.equal(initial.headers.get('location'), '/seaops/');
  assert.equal(repeated.headers.get('location'), '/seaops/');
  assert.deepEqual(initial.headers.getSetCookie(), repeated.headers.getSetCookie());
  assert.deepEqual(calls, { token: 1, profile: 1 });

  const replay = await browser(path + 'valid-code', options);
  assert.equal(replay.headers.get('location'), '/seaops/?auth=failed');
  assert.deepEqual(calls, { token: 1, profile: 1 });
});

test('serves the preview over loopback HTTP without allowing public HTTP callbacks', async (t) => {
  assert.throws(() => createAuthServer({
    ...config, redirectUri: 'http://seaops.example' + callbackPath,
  }), /Use an exact HTTPS or local/);

  const browser = await start(t, undefined, {
    ...config, redirectUri: 'http://127.0.0.1:8089' + callbackPath,
  });
  const response = await browser('/seaops/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(await response.text(), /用知乎登录/);
});
