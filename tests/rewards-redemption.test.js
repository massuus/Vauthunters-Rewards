import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createRewardsHandlers,
  createRewardsStore,
} from '../functions/services/rewards-redemption.js';
import { onRequest as loginRoute } from '../functions/api/auth/rewards/login.js';
import { onRequest as callbackRoute } from '../functions/api/auth/rewards/callback.js';
import { onRequest as redeemRoute } from '../functions/api/rewards/redeem.js';
import { sha256, encryptSecret } from '../functions/utils/crypto.js';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import {
  completeRewardsHandoff,
  REWARDS_LOGIN_AUDIENCE,
} from '../functions/services/rewards-login.js';

const origin = 'https://example.com';
const env = {
  APP_ORIGIN: origin,
  REWARDS_API_KEY: 'test-rewards-api-key',
  REWARDS_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-with-enough-length',
};
const token = [
  'eyJhbGciOiJSUzUxMiJ9',
  Buffer.from(
    JSON.stringify({
      minecraft: { name: 'TestPlayer', identifier: '069a79f4-44e9-4726-a5be-fca90e38aaf5' },
    })
  ).toString('base64url'),
  'synthetic-signature',
].join('.');
const sqlite = await import('node:sqlite').catch(() => null);

test('unlock status looks up only the signed-in Minecraft identity and excludes credentials', async () => {
  let lookups = 0;
  const f = fixture({
    fetchUpstream: async (url, init) => {
      lookups += 1;
      assert.equal(
        url,
        'https://rewards.vaulthunters.gg/rewards?minecraft=069a79f4-44e9-4726-a5be-fca90e38aaf5'
      );
      assert.equal(init.headers.Authorization, 'Bearer test-rewards-api-key');
      assert.equal(init.redirect, 'manual');
      return Response.json({
        sets: [' CHRISTMAS_2026_PRIDE_KEEPERS_WAND '],
        token,
        privateField: 'private',
      });
    },
  });
  const anonymous = await f.handlers.status(f.context('/api/rewards/status'));
  assert.equal(anonymous.status, 401);
  assert.equal(lookups, 0);
  const cookie = await f.signIn();
  const response = await f.handlers.status(
    f.context('/api/rewards/status?minecraft=another-player', { headers: { cookie } })
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    playerName: 'TestPlayer',
    unlockedSets: ['christmas_2026_pride_keepers_wand'],
  });
  assert.equal(lookups, 1);
  [...f.sessions.values()][0].expires_at = 0;
  assert.equal(
    (await f.handlers.status(f.context('/api/rewards/status', { headers: { cookie } }))).status,
    401
  );
  assert.equal(lookups, 1);
});

test('unlock lookup failures never report an empty unlocked list as a successful response', async () => {
  const f = fixture({ fetchUpstream: async () => Response.json({ rewards: {} }) });
  const cookie = await f.signIn();
  const response = await f.handlers.status(
    f.context('/api/rewards/status', { headers: { cookie } })
  );
  assert.equal(response.status, 502);
  assert.equal((await response.json()).unlockedSets, undefined);
});

test('real handoff adapter validates the documented MinecraftAuth signed return', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS512');
  const pem = await exportSPKI(publicKey);
  const claims = {
    minecraft: { identifier: '069a79f4-44e9-4726-a5be-fca90e38aaf5', name: 'TestPlayer' },
    twitch: { identifier: '12345', name: 'testplayer' },
  };
  const issuedAt = Math.floor(Date.now() / 1000);
  const sign = (overrides = {}) =>
    new SignJWT({
      ...claims,
      sub: 'test-account',
      iss: 'MinecraftAuth.me',
      aud: REWARDS_LOGIN_AUDIENCE,
      iat: issuedAt,
      exp: issuedAt + 600,
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS512' })
      .sign(privateKey);
  let publicKeyRequests = 0;
  const verify = async (value, flowStartedAt = issuedAt * 1000) =>
    completeRewardsHandoff({
      request: new Request(
        `${origin}/api/auth/rewards/callback/${'x'.repeat(43)}?token=${encodeURIComponent(value)}`
      ),
      flowStartedAt,
      fetchUpstream: async (url, init) => {
        assert.equal(url, 'https://minecraftauth.me/rsa');
        assert.equal(init.redirect, 'manual');
        publicKeyRequests += 1;
        return new Response(pem);
      },
    });
  const value = await sign();
  assert.deepEqual(await verify(value), { token: value, expiresAt: (issuedAt + 600) * 1000 });
  for (const invalid of [
    { aud: 'another-app' },
    { iss: 'another-issuer' },
    { exp: issuedAt - 1 },
    { minecraft: null },
    { twitch: null },
    { iat: issuedAt - 700 },
  ])
    await assert.rejects(verify(await sign(invalid)));
  await assert.rejects(verify(value, (issuedAt + 60) * 1000));
  await assert.rejects(verify('invalid-token'));
  assert.ok(publicKeyRequests >= 8);
});

test(
  'D1 store migration supports atomic flow consumption, session expiry cleanup and deletion',
  { skip: !sqlite },
  async (t) => {
    const database = new sqlite.DatabaseSync(':memory:');
    t.after(() => database.close());
    database.exec(
      readFileSync(new URL('../migrations/0012_rewards_redemption.sql', import.meta.url), 'utf8')
    );
    const db = {
      prepare(sql) {
        const statement = database.prepare(sql);
        return {
          bind: (...args) => ({
            first: async () => statement.get(...args) || null,
            run: async () => statement.run(...args),
          }),
        };
      },
      async batch(statements) {
        for (const statement of statements) await statement.run();
      },
    };
    const store = createRewardsStore({ LEADERBOARD_DB: db });
    const expiresAt = Date.now() + 60_000;
    await store.putFlow('expired-flow', 0);
    await store.putFlow('flow', expiresAt);
    assert.equal(await store.takeFlow('expired-flow'), null);
    const consumed = await Promise.all([store.takeFlow('flow'), store.takeFlow('flow')]);
    assert.equal(consumed.filter(Boolean).length, 1);
    assert.equal(consumed.find(Boolean).expires_at, expiresAt);
    await store.putSession('expired-session', 'ciphertext', 0);
    await store.putSession('session', 'ciphertext', expiresAt);
    assert.equal(await store.getSession('expired-session'), null);
    assert.equal((await store.getSession('session')).token_ciphertext, 'ciphertext');
    await store.deleteSession('session');
    assert.equal(await store.getSession('session'), null);
  }
);

function fixture({ handoff, upstreamStatus = 200, fetchUpstream } = {}) {
  const flows = new Map();
  const sessions = new Map();
  const calls = [];
  const store = {
    async putFlow(hash, expires_at) {
      flows.set(hash, { expires_at });
    },
    async takeFlow(hash) {
      const row = flows.get(hash);
      flows.delete(hash);
      return row;
    },
    async putSession(hash, token_ciphertext, expires_at) {
      sessions.set(hash, { token_ciphertext, expires_at });
    },
    async getSession(hash) {
      return sessions.get(hash);
    },
    async deleteSession(hash) {
      sessions.delete(hash);
    },
  };
  const handlers = createRewardsHandlers({
    completeHandoff: handoff || (async () => ({ token, expiresAt: Date.now() + 60_000 })),
    storeFor: () => store,
    fetchUpstream:
      fetchUpstream ||
      (async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ token, secret: 'never-forward-me' }), {
          status: upstreamStatus,
        });
      }),
  });
  const context = (path, init = {}) => ({ request: new Request(`${origin}${path}`, init), env });
  const redeem = (sessionCookie, body = { code: 'iskall85-avpn' }, headers = {}) =>
    handlers.redeem(
      context('/api/rewards/redeem', {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-rewards-request': '1',
          cookie: sessionCookie,
          ...headers,
        },
        body: JSON.stringify(body),
      })
    );
  async function start(returnTo = 'https://evil.example', pendingCookie = '') {
    const response = await handlers.login(
      context(`/api/auth/rewards/login?returnTo=${encodeURIComponent(returnTo)}`, {
        headers: { cookie: pendingCookie },
      })
    );
    assert.equal(response.status, 302);
    const redirect = new URL(response.headers.get('location'));
    assert.equal(redirect.origin, 'https://rewards.vaulthunters.gg');
    assert.equal(redirect.pathname, '/connect/login');
    const callback = new URL(redirect.searchParams.get('redirect'));
    assert.equal(callback.origin, origin);
    assert.match(callback.pathname, /^\/api\/auth\/rewards\/callback\/[A-Za-z0-9_-]{43}$/);
    assert.equal(callback.search, '');
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
    assert.match(cookie, /Path=\/api\/auth\/rewards\/callback/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { callback, cookie: cookie.split(';')[0] };
  }
  async function finish(flow) {
    return handlers.callback({
      request: new Request(flow.callback, { headers: { cookie: flow.cookie } }),
      env,
    });
  }
  async function signIn() {
    const response = await finish(await start());
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `${origin}/?codes`);
    const cookies = response.headers.get('set-cookie');
    assert.doesNotMatch(cookies, new RegExp(token));
    return cookies.match(/vhr_rewards_session=[A-Za-z0-9_-]+/)[0];
  }
  return { handlers, context, redeem, start, finish, signIn, flows, sessions, calls };
}

test('production routes require an encryption key before login or storage', async () => {
  for (const [route, path, method] of [
    [loginRoute, '/api/auth/rewards/login', 'GET'],
    [callbackRoute, '/api/auth/rewards/callback', 'GET'],
    [redeemRoute, '/api/rewards/redeem', 'POST'],
  ]) {
    const response = await route({ request: new Request(origin + path, { method }), env: {} });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('location'), null);
    assert.match(await response.text(), /not configured/);
  }
  assert.equal((await redeemRoute({ request: new Request(origin), env })).status, 405);
});

test('mock handoff keeps encrypted credentials server-side and redeems with the documented token DTO', async () => {
  const f = fixture();
  const sessionCookie = await f.signIn();
  assert.equal(f.calls.length, 0, 'callback does not redeem');
  const row = [...f.sessions.values()][0];
  assert.match(row.token_ciphertext, /^v1\./);
  assert.ok(!row.token_ciphertext.includes(token));
  const opaque = sessionCookie.split('=')[1];
  assert.ok(f.sessions.has(await sha256(opaque)));
  const response = await f.redeem(sessionCookie);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    message: 'TestPlayer redeemed this reward successfully.',
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const call = f.calls[0];
  assert.equal(call.url, 'https://rewards.vaulthunters.gg/codes/redeem-user');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'manual');
  assert.equal(call.init.headers.authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(call.init.body), { code: 'iskall85-avpn', token });
});

test('homepage login and duplicate callbacks return home without automatically redeeming', async () => {
  const f = fixture();
  const flow = await f.start('/');
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await f.finish(flow);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `${origin}/`);
  }
  assert.equal(f.sessions.size, 1);
  assert.equal(f.calls.length, 0);
});

test('callbacks reject invalid state and expiry while duplicate returns cannot create another session', async () => {
  const f = fixture();
  const flow = await f.start();
  assert.equal(
    (await f.handlers.callback({ request: new Request(flow.callback), env })).status,
    400
  );
  assert.equal(
    (await f.finish({ ...flow, cookie: `vhr_rewards_state=${'x'.repeat(43)}` })).status,
    400
  );
  assert.equal((await f.finish(flow)).status, 303);
  assert.equal((await f.finish(flow)).status, 303);
  assert.equal(f.sessions.size, 1);
  const expired = await f.start();
  f.flows.get(await sha256(expired.callback.pathname.split('/').at(-1))).expires_at = 0;
  assert.equal((await f.finish(expired)).status, 400);
  const cancelled = await f.start();
  cancelled.callback.searchParams.set('error', token);
  const response = await f.finish(cancelled);
  assert.equal(response.status, 400);
  assert.ok(!(await response.text()).includes(token));
  assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
});

test('a successful return alone or query token cannot establish a Rewards session', async () => {
  const f = fixture({ handoff: async () => null });
  const flow = await f.start();
  flow.callback.searchParams.set('token', token);
  flow.callback.searchParams.set('access_token', token);
  const response = await f.finish(flow);
  assert.equal(response.status, 400);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.calls.length, 0);
  assert.ok(!(await response.text()).includes(token));
});

test('redemption rejects cross-origin, missing security header, browser tokens, invalid codes and absent/expired sessions', async () => {
  const f = fixture();
  const session = await f.signIn();
  assert.equal(
    (await f.redeem(session, undefined, { origin: 'https://evil.example' })).status,
    403
  );
  assert.equal((await f.redeem(session, undefined, { 'x-rewards-request': '' })).status, 403);
  assert.equal((await f.redeem(session, { code: 'code', token })).status, 400);
  assert.equal((await f.redeem(session, { code: '<script>' })).status, 400);
  assert.equal((await f.redeem('')).status, 401);
  [...f.sessions.values()][0].expires_at = 0;
  assert.equal((await f.redeem(session)).status, 401);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.calls.length, 0);
});

test('upstream failures are sanitized and unauthorized sessions are invalidated', async () => {
  for (const [upstreamStatus, expected] of [
    [400, 400],
    [401, 401],
    [500, 502],
    [302, 502],
  ]) {
    const f = fixture({ upstreamStatus });
    const session = await f.signIn();
    const response = await f.redeem(session);
    assert.equal(response.status, expected);
    assert.ok(!(await response.text()).includes(token));
    if (upstreamStatus === 401) assert.equal(f.sessions.size, 0);
  }
  const f = fixture({
    fetchUpstream: async () => {
      throw new Error(token);
    },
  });
  const response = await f.redeem(await f.signIn());
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes(token));
});

test('already claimed responses use fixed feedback without leaking the upstream body', async () => {
  const f = fixture({
    fetchUpstream: async () =>
      Response.json(
        {
          message: 'User already has this reward.',
          token,
        },
        { status: 400 }
      ),
  });
  const response = await f.redeem(await f.signIn());
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'TestPlayer has already claimed this reward.' });
});

test('logout deletes the session, clears cookies and rejects cross-origin requests', async () => {
  const f = fixture();
  const cookie = await f.signIn();
  const logout = (originHeader = origin) =>
    f.handlers.logout(
      f.context('/api/auth/rewards/logout', {
        method: 'POST',
        headers: { origin: originHeader, cookie, 'x-rewards-request': '1' },
      })
    );
  assert.equal((await logout('https://evil.example')).status, 403);
  assert.equal(f.sessions.size, 1);
  assert.equal((await f.handlers.logout(f.context('/api/auth/rewards/logout'))).status, 405);
  const response = await logout();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('set-cookie'), /vhr_rewards_session=; Max-Age=0/);
  assert.match(response.headers.get('set-cookie'), /vhr_rewards_state=; Max-Age=0/);
  assert.equal(f.sessions.size, 0);
  assert.equal((await f.redeem(cookie)).status, 401);
  assert.equal((await logout()).status, 200);
});

test('navigation preloads cannot create login flows or consume a callback before real navigation', async () => {
  const f = fixture();
  const preloadHeaders = { 'service-worker-navigation-preload': 'true' };
  const ignoredStart = await f.handlers.login(
    f.context('/api/auth/rewards/login', { headers: preloadHeaders })
  );
  assert.equal(ignoredStart.status, 204);
  assert.equal(ignoredStart.headers.get('set-cookie'), null);
  assert.equal(f.flows.size, 0);
  const flow = await f.start();
  const ignoredCallback = await f.handlers.callback({
    request: new Request(flow.callback, { headers: { ...preloadHeaders, cookie: flow.cookie } }),
    env,
  });
  assert.equal(ignoredCallback.status, 204);
  assert.equal(ignoredCallback.headers.get('set-cookie'), null);
  assert.equal(f.flows.size, 1);
  assert.equal(f.sessions.size, 0);
  const response = await f.finish(flow);
  assert.equal(response.status, 303);
  assert.match(response.headers.get('set-cookie'), /vhr_rewards_session=/);
  assert.equal(f.sessions.size, 1);
});

function namedCookie(response, name) {
  const match = response.headers.get('set-cookie')?.match(new RegExp(`${name}=([^; ,]+)`));
  return match ? `${name}=${match[1]}` : '';
}

test('an explicit anonymous redemption resumes once after login and returns a private receipt', async () => {
  for (const returnTo of ['/', '/?codes']) {
    const f = fixture();
    const response = await f.redeem('');
    assert.equal(response.status, 401);
    const pending = namedCookie(response, 'vhr_rewards_action');
    assert.ok(pending);
    assert.ok(!pending.includes('iskall85-avpn'));
    assert.equal(f.calls.length, 0);
    const notAReceipt = await f.handlers.result(
      f.context('/api/rewards/result', { headers: { cookie: pending } })
    );
    assert.equal(notAReceipt.status, 204);
    assert.equal(
      notAReceipt.headers.get('set-cookie'),
      null,
      'reading a receipt cannot erase a pending action'
    );
    const flow = await f.start(returnTo, pending);
    const preload = await f.handlers.callback({
      request: new Request(flow.callback, {
        headers: { cookie: flow.cookie, 'service-worker-navigation-preload': 'true' },
      }),
      env,
    });
    assert.equal(preload.status, 204);
    assert.equal(f.calls.length, 0);
    const callback = await f.finish(flow);
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), origin + returnTo);
    assert.equal(f.calls.length, 1);
    assert.equal(JSON.parse(f.calls[0].init.body).code, 'iskall85-avpn');
    assert.equal((await f.finish(flow)).status, 303);
    assert.equal(f.calls.length, 1, 'replaying the callback cannot redeem twice');
    const receiptCookie = namedCookie(callback, 'vhr_rewards_action');
    const receipt = await f.handlers.result(
      f.context('/api/rewards/result', { headers: { cookie: receiptCookie } })
    );
    assert.deepEqual(await receipt.json(), {
      code: 'iskall85-avpn',
      message: 'TestPlayer redeemed this reward successfully.',
    });
    assert.equal(receipt.headers.get('cache-control'), 'no-store');
    assert.match(receipt.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await f.handlers.result(f.context('/api/rewards/result'))).status, 204);
    assert.equal(f.calls.length, 1, 'reading or refreshing a receipt never redeems');
  }
});

test('cancelled login, stale or tampered actions never redeem a code', async () => {
  const f = fixture();
  const pending = namedCookie(await f.redeem(''), 'vhr_rewards_action');
  const cancelled = await f.start('/', pending);
  cancelled.callback.searchParams.set('error', 'cancelled');
  assert.equal((await f.finish(cancelled)).status, 400);
  assert.equal(f.calls.length, 0);
  const expiredValue = await encryptSecret(
    JSON.stringify({ type: 'pending', code: 'iskall85-avpn', expiresAt: Date.now() - 1 }),
    env.REWARDS_TOKEN_ENCRYPTION_KEY
  );
  const expired = await f.start('/', `vhr_rewards_action=${expiredValue}`);
  assert.equal((await f.finish(expired)).status, 303);
  const tampered = await f.start('/', 'vhr_rewards_action=invalid');
  assert.equal((await f.finish(tampered)).status, 303);
  assert.equal(f.calls.length, 0);
  const denied = await f.redeem('', { code: 'iskall85-avpn' }, { origin: 'https://evil.example' });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('set-cookie'), null);
});

test('a failed resumed redemption returns safe feedback without repeating the request', async () => {
  const f = fixture({ upstreamStatus: 500 });
  const pending = namedCookie(await f.redeem(''), 'vhr_rewards_action');
  const flow = await f.start('/', pending);
  const callback = await f.finish(flow);
  assert.equal(callback.status, 303);
  const receipt = await f.handlers.result(
    f.context('/api/rewards/result', {
      headers: { cookie: namedCookie(callback, 'vhr_rewards_action') },
    })
  );
  const data = await receipt.json();
  assert.match(data.error, /could not confirm/);
  assert.ok(!JSON.stringify(data).includes(token));
  await f.finish(flow);
  assert.equal(f.calls.length, 1);
});
