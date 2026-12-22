import { importSPKI, jwtVerify } from 'jose';
import { ApiError } from '../utils/http.js';

// The application requested by Rewards /connect/login, observed on its redirect.
export const REWARDS_LOGIN_AUDIENCE = 'daNIp4ZTaMqgcS8b';
const PUBLIC_KEY_URL = 'https://minecraftauth.me/rsa';

export async function completeRewardsHandoff({ request, flowStartedAt, fetchUpstream = fetch }) {
  const tokens = new URL(request.url).searchParams.getAll('token');
  const token = tokens[0];
  if (tokens.length !== 1 || !token || token.length > 8192) {
    throw new ApiError(400, 'Minecraft login did not return a valid token. Please sign in again.');
  }
  let response;
  try {
    response = await fetchUpstream(PUBLIC_KEY_URL, {
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    // This request contains only the fixed public key URL, never a credential.
    console.error('MinecraftAuth public key request failed', { message: error.message });
    throw new ApiError(502, 'Minecraft login verification is unavailable. Please try again.');
  }
  if (!response.ok) throw new ApiError(502, 'Minecraft login verification is unavailable.');
  let key;
  try {
    key = await importSPKI(await response.text(), 'RS512');
  } catch (error) {
    console.error('MinecraftAuth public key import failed', { message: error.message });
    throw new ApiError(502, 'Minecraft login verification key could not be loaded.');
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ['RS512'],
      issuer: 'MinecraftAuth.me',
      audience: REWARDS_LOGIN_AUDIENCE,
      requiredClaims: ['sub', 'iat', 'exp'],
      maxTokenAge: '10m',
    }));
  } catch {
    throw new ApiError(400, 'Minecraft login could not be verified. Please sign in again.');
  }
  if (
    !payload.sub ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      payload.minecraft?.identifier || ''
    ) ||
    !/^\d+$/.test(payload.twitch?.identifier || '') ||
    payload.iat * 1000 < flowStartedAt - 5_000
  ) {
    throw new ApiError(400, 'Minecraft and Twitch must both be linked for this login.');
  }
  return { token, expiresAt: payload.exp * 1000 };
}
