import { decryptSecret, encryptSecret, randomToken, sha256 } from '../utils/crypto.js';
import { requireAppDb } from '../utils/database.js';
import { completeRewardsHandoff } from './rewards-login.js';
import { decodeJwt } from 'jose';
import { getRewardsAuthHeaders } from '../utils/config.js';
import { normalizeRewardsPayload } from './rewards.js';
import {
  ApiError,
  assertSameOrigin,
  getExpectedOrigin,
  isSecureRequest,
  methodNotAllowed,
  noStoreJson,
  parseCookies,
  readJson,
  serializeCookie,
} from '../utils/http.js';

const REWARDS_ORIGIN = 'https://rewards.vaulthunters.gg';
const CALLBACK_PATH = '/api/auth/rewards/callback';
const STATE_COOKIE = 'vhr_rewards_state';
const SESSION_COOKIE = 'vhr_rewards_session';
const ACTION_COOKIE = 'vhr_rewards_action';
const FLOW_TTL = 600;
const SESSION_TTL = 3600;

export function createRewardsStore(env) {
  const db = requireAppDb(env);
  return {
    async putFlow(hash, expiresAt) {
      await db.batch([
        db.prepare('DELETE FROM rewards_login_flows WHERE expires_at <= ?').bind(Date.now()),
        db
          .prepare('INSERT INTO rewards_login_flows (state_hash, expires_at) VALUES (?, ?)')
          .bind(hash, expiresAt),
      ]);
    },
    async takeFlow(hash) {
      // Atomic consumption prevents two callbacks from reusing the same login request.
      return db
        .prepare('DELETE FROM rewards_login_flows WHERE state_hash = ? RETURNING expires_at')
        .bind(hash)
        .first();
    },
    async putSession(hash, ciphertext, expiresAt) {
      await db.batch([
        db.prepare('DELETE FROM rewards_sessions WHERE expires_at <= ?').bind(Date.now()),
        db
          .prepare(
            'INSERT INTO rewards_sessions (session_hash, token_ciphertext, expires_at) VALUES (?, ?, ?)'
          )
          .bind(hash, ciphertext, expiresAt),
      ]);
    },
    async getSession(hash) {
      return db
        .prepare('SELECT token_ciphertext, expires_at FROM rewards_sessions WHERE session_hash = ?')
        .bind(hash)
        .first();
    },
    async deleteSession(hash) {
      await db.prepare('DELETE FROM rewards_sessions WHERE session_hash = ?').bind(hash).run();
    },
  };
}

function cookie(request, name, value, maxAge, path = '/') {
  return serializeCookie(name, value, {
    maxAge,
    path,
    httpOnly: true,
    secure: isSecureRequest(request),
    sameSite: 'Lax',
  });
}

function privateHeaders() {
  return { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
}

function validOpaqueToken(value) {
  return /^[A-Za-z0-9_-]{43}$/.test(value || '');
}

function playerNameFor(identity) {
  const name = identity.minecraft?.name;
  return /^[a-z0-9_]{1,16}$/i.test(name || '') ? name : 'This account';
}

// Tests may inject an isolated store and upstream transport.
export function createRewardsHandlers({
  completeHandoff = completeRewardsHandoff,
  storeFor = createRewardsStore,
  fetchUpstream = (...args) => fetch(...args),
} = {}) {
  function requireReady(env) {
    if (String(env?.REWARDS_TOKEN_ENCRYPTION_KEY || '').length < 24) {
      throw new ApiError(503, 'Rewards login is not configured yet. Use the official redeem site.');
    }
  }

  function failure(error, headers = {}) {
    // Neither upstream bodies nor exception messages may contain browser-visible credentials.
    return noStoreJson(
      {
        error:
          error instanceof ApiError
            ? error.message
            : 'Rewards request failed. Use the official redeem site.',
      },
      error instanceof ApiError ? error.status : 502,
      { ...privateHeaders(), ...headers }
    );
  }

  async function requireSession(request, env) {
    const session = parseCookies(request)[SESSION_COOKIE];
    if (!validOpaqueToken(session)) throw new ApiError(401, 'Sign in to Rewards to redeem here.');
    const store = storeFor(env);
    const hash = await sha256(session);
    const row = await store.getSession(hash);
    if (!row || !Number.isFinite(row.expires_at) || row.expires_at <= Date.now()) {
      if (row) await store.deleteSession(hash);
      throw new ApiError(401, 'Sign in to Rewards to redeem here.');
    }
    const token = await decryptSecret(row.token_ciphertext, env.REWARDS_TOKEN_ENCRYPTION_KEY);
    // The token was verified at login and is loaded from our encrypted session.
    return { store, hash, token, identity: decodeJwt(token) };
  }

  async function readAction(value, env) {
    try {
      const action = JSON.parse(await decryptSecret(value, env.REWARDS_TOKEN_ENCRYPTION_KEY));
      if (!Number.isFinite(action.expiresAt) || action.expiresAt <= Date.now()) return null;
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(action.code || '')) return null;
      return action;
    } catch {
      return null;
    }
  }

  async function actionCookie(request, env, action) {
    const value = await encryptSecret(
      JSON.stringify({ ...action, expiresAt: Date.now() + FLOW_TTL * 1000 }),
      env.REWARDS_TOKEN_ENCRYPTION_KEY
    );
    return cookie(request, ACTION_COOKIE, value, FLOW_TTL);
  }

  async function redeemWithSession({ store, hash, token, identity }, code) {
    const playerName = playerNameFor(identity);
    const response = await fetchUpstream(`${REWARDS_ORIGIN}/codes/redeem-user`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      // The documented DTO accepts the login token explicitly as well as
      // the Authorization header. Both stay entirely on the server.
      body: JSON.stringify({ code, token }),
    });
    if (response.status === 401) {
      await store.deleteSession(hash);
      throw new ApiError(401, 'Rewards login expired. Sign in again.');
    }
    if (response.status === 400) {
      const result = await response.json().catch(() => null);
      const message = typeof result?.message === 'string' ? result.message : '';
      if (/already/i.test(message) && /redeem|claim|unlock|own|has|have|reward/i.test(message)) {
        throw new ApiError(400, `${playerName} has already claimed this reward.`);
      }
      throw new ApiError(
        400,
        'This code could not be redeemed. It may be expired or already claimed.'
      );
    }
    if (!response.ok)
      throw new ApiError(
        502,
        'Rewards could not confirm redemption. Check the official site before retrying.'
      );
    // Never forward the upstream response, even on success.
    return noStoreJson(
      { message: `${playerName} redeemed this reward successfully.` },
      200,
      privateHeaders()
    );
  }

  return {
    async result({ request, env }) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const action = await readAction(parseCookies(request)[ACTION_COOKIE], env);
      if (action?.type !== 'result')
        return new Response(null, { status: 204, headers: privateHeaders() });
      return noStoreJson({ code: action.code, message: action.message, error: action.error }, 200, {
        ...privateHeaders(),
        'Set-Cookie': cookie(request, ACTION_COOKIE, '', 0),
      });
    },

    async logout({ request, env }) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      try {
        assertSameOrigin(request, env);
        if (request.headers.get('x-rewards-request') !== '1') {
          throw new ApiError(403, 'Rewards request security check failed.');
        }
        const session = parseCookies(request)[SESSION_COOKIE];
        if (validOpaqueToken(session)) await storeFor(env).deleteSession(await sha256(session));
        const headers = new Headers(privateHeaders());
        headers.append('Set-Cookie', cookie(request, SESSION_COOKIE, '', 0));
        headers.append('Set-Cookie', cookie(request, ACTION_COOKIE, '', 0));
        headers.append('Set-Cookie', cookie(request, STATE_COOKIE, '', 0, CALLBACK_PATH));
        return noStoreJson({ message: 'Signed out.' }, 200, headers);
      } catch (error) {
        return failure(error);
      }
    },

    async status({ request, env }) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      try {
        requireReady(env);
        const { identity } = await requireSession(request, env);
        const headers = getRewardsAuthHeaders(env);
        if (!headers) throw new ApiError(503, 'Unlocked reward status is not configured.');
        const minecraftId = identity.minecraft?.identifier;
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(minecraftId || '')
        )
          throw new ApiError(401, 'Sign in with Minecraft to see unlocked rewards.');
        const response = await fetchUpstream(
          `${REWARDS_ORIGIN}/rewards?minecraft=${encodeURIComponent(minecraftId)}`,
          {
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(8_000),
          }
        );
        const payload = response.status === 404 ? { sets: [] } : await response.json();
        if ((!response.ok && response.status !== 404) || !Array.isArray(payload?.sets))
          throw new ApiError(502, 'Unlocked rewards could not be loaded. Please try again.');
        return noStoreJson(
          {
            playerName: playerNameFor(identity),
            unlockedSets: normalizeRewardsPayload(payload).sets,
          },
          200,
          privateHeaders()
        );
      } catch (error) {
        return failure(error);
      }
    },

    async login({ request, env }) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      // Older service workers preload these navigations, then discard their
      // responses. Never create or consume a login flow on that background request.
      if (request.headers.has('service-worker-navigation-preload'))
        return new Response(null, { status: 204, headers: privateHeaders() });
      try {
        requireReady(env);
        const state = randomToken();
        const pendingValue = parseCookies(request)[ACTION_COOKIE];
        const pending = await readAction(pendingValue, env);
        const continuation = pending?.type === 'pending' ? pendingValue : '';
        const returnPage =
          new URL(request.url).searchParams.get('returnTo') === '/' ? 'home' : 'codes';
        await storeFor(env).putFlow(await sha256(state), Date.now() + FLOW_TTL * 1000);
        // Rewards appends ?token= to its external return URL. Keep state in the
        // path so that redirect does not overwrite or corrupt a state query.
        const callback = new URL(`${CALLBACK_PATH}/${state}`, getExpectedOrigin(request, env));
        const login = new URL('/connect/login', REWARDS_ORIGIN);
        login.searchParams.set('redirect', callback.toString());
        const headers = new Headers({
          ...privateHeaders(),
          Location: login.toString(),
          'Set-Cookie': cookie(
            request,
            STATE_COOKIE,
            `${state}|${returnPage}|${continuation}`,
            FLOW_TTL,
            CALLBACK_PATH
          ),
        });
        headers.append('Set-Cookie', cookie(request, ACTION_COOKIE, '', 0));
        return new Response(null, { status: 302, headers });
      } catch (error) {
        return failure(error);
      }
    },

    async callback({ request, env, params }) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      if (request.headers.has('service-worker-navigation-preload'))
        return new Response(null, { status: 204, headers: privateHeaders() });
      const clearState = cookie(request, STATE_COOKIE, '', 0, CALLBACK_PATH);
      try {
        requireReady(env);
        const url = new URL(request.url);
        const state = params?.state || url.pathname.slice(CALLBACK_PATH.length + 1);
        const [cookieState, returnPage, continuation] = String(
          parseCookies(request)[STATE_COOKIE] || ''
        ).split('|');
        const returnPath = returnPage === 'home' ? '/' : '/?codes';
        if (!validOpaqueToken(state) || state !== cookieState) {
          throw new ApiError(400, 'Rewards login security check failed. Please start again.');
        }
        const store = storeFor(env);
        const flow = await store.takeFlow(await sha256(state));
        if (!flow) {
          // Browsers can load the same callback twice in parallel. A consumed
          // flow cannot create another session, but can safely return to codes.
          return new Response(null, {
            status: 303,
            headers: {
              ...privateHeaders(),
              Location: new URL(returnPath, getExpectedOrigin(request, env)).toString(),
              'Set-Cookie': clearState,
            },
          });
        }
        if (!Number.isFinite(flow.expires_at) || flow.expires_at <= Date.now()) {
          throw new ApiError(400, 'Rewards login expired. Please start again.');
        }
        if (url.searchParams.has('error') || url.searchParams.get('status') === 'canceled') {
          throw new ApiError(400, 'Rewards login was cancelled. Use the official redeem site.');
        }
        const handoff = await completeHandoff({
          request,
          env,
          flowStartedAt: flow.expires_at - FLOW_TTL * 1000,
          fetchUpstream,
        });
        if (
          !handoff?.token ||
          typeof handoff.token !== 'string' ||
          !Number.isFinite(handoff.expiresAt) ||
          handoff.expiresAt <= Date.now()
        ) {
          throw new ApiError(400, 'Minecraft login could not be verified. Please sign in again.');
        }
        const expiresAt = Math.min(handoff.expiresAt, Date.now() + SESSION_TTL * 1000);
        const session = randomToken();
        const hash = await sha256(session);
        await store.putSession(
          hash,
          await encryptSecret(handoff.token, env.REWARDS_TOKEN_ENCRYPTION_KEY),
          expiresAt
        );
        const headers = new Headers({
          ...privateHeaders(),
          Location: new URL(returnPath, getExpectedOrigin(request, env)).toString(),
        });
        headers.append('Set-Cookie', clearState);
        headers.append(
          'Set-Cookie',
          cookie(
            request,
            SESSION_COOKIE,
            session,
            Math.max(1, Math.floor((expiresAt - Date.now()) / 1000))
          )
        );
        const pending = await readAction(continuation, env);
        if (pending?.type === 'pending') {
          let result;
          try {
            result = await redeemWithSession(
              { store, hash, token: handoff.token, identity: decodeJwt(handoff.token) },
              pending.code
            );
          } catch (error) {
            result = failure(error);
          }
          headers.append(
            'Set-Cookie',
            await actionCookie(request, env, {
              type: 'result',
              code: pending.code,
              ...(await result.json()),
            })
          );
        }
        // Consuming the flow above makes the continuation a single attempt.
        // Ordinary sign-in has no pending action and never redeems a code.
        return new Response(null, { status: 303, headers });
      } catch (error) {
        return failure(error, { 'Set-Cookie': clearState });
      }
    },

    async redeem({ request, env }) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      let selectedCode;
      try {
        requireReady(env);
        assertSameOrigin(request, env);
        if (request.headers.get('x-rewards-request') !== '1') {
          throw new ApiError(403, 'Rewards request security check failed.');
        }
        const body = await readJson(request, 1024);
        if (
          typeof body.code !== 'string' ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(body.code) ||
          Object.keys(body).some((key) => key !== 'code')
        ) {
          throw new ApiError(400, 'Provide a reward code only.');
        }
        selectedCode = body.code;
        const { store, hash, token, identity } = await requireSession(request, env);
        return await redeemWithSession({ store, hash, token, identity }, body.code);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401 && selectedCode) {
          return failure(error, {
            'Set-Cookie': await actionCookie(request, env, { type: 'pending', code: selectedCode }),
          });
        }
        return failure(error);
      }
    },
  };
}

export const rewardsHandlers = createRewardsHandlers();
