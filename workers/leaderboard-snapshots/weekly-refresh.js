import {
  getRewardsAuthHeaders,
  REWARDS_URL,
  REQUEST_HEADERS,
} from '../../functions/utils/config.js';
import { fetchWithTimeout } from '../../functions/utils/fetch-utils.js';
import { normalizeRewardsPayload } from '../../functions/services/rewards.js';

export const WEEKLY_REFRESH_CRON = '0 2 * * MON';
export const REFRESH_BATCH_SIZE = 5;
export const BATCH_PAUSE_MS = 60_000;
const REQUEST_PAUSE_MS = 2_000;
const ERROR_PAUSE_MS = 15 * 60_000;
const MAX_ATTEMPTS = 3;
const MAX_RUN_MS = 6 * 24 * 60 * 60_000;
const JOB_KEY = 'weekly-rewards-refresh';

function retryDelay(value, now) {
  if (!value) return ERROR_PAUSE_MS;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(ERROR_PAUSE_MS, delay) : ERROR_PAUSE_MS;
}

async function lookupSets(env, uuid, transport, now) {
  const response = await transport(
    `${REWARDS_URL}${encodeURIComponent(uuid)}`,
    { headers: { ...REQUEST_HEADERS, ...getRewardsAuthHeaders(env) }, redirect: 'manual' },
    10_000
  );
  if (!response.ok) {
    await response.body?.cancel();
    return {
      error: `http-${response.status}`,
      blocked: response.status === 401 || response.status === 403,
      unavailable: response.status === 429 || response.status >= 500,
      delay: retryDelay(response.headers.get('retry-after'), now()),
    };
  }
  const payload = await response.json();
  // A missing/malformed sets field must never erase a player's stored count.
  if (
    !Array.isArray(payload?.sets) ||
    payload.sets.some((set) => typeof set !== 'string' || !set.trim())
  )
    throw new Error('Invalid rewards response');
  return { count: normalizeRewardsPayload(payload).sets.length };
}

// Persistence is injected so the checkpoint/backoff logic can be tested without
// calling upstream services. The one publisher object coordinates one scan.
export function createWeeklyRefresh(
  storage,
  env,
  {
    transport = fetchWithTimeout,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    report = (job) => console.info(JSON.stringify({ event: 'weekly-rewards-refresh', ...job })),
  } = {}
) {
  async function save(job) {
    await storage.transaction(async (transaction) => {
      await transaction.put(JOB_KEY, job);
      if (job.status === 'running') await transaction.setAlarm(job.nextAt);
      else await transaction.deleteAlarm();
    });
  }

  async function start() {
    if (!getRewardsAuthHeaders(env)) throw new Error('Weekly refresh requires REWARDS_API_KEY.');
    const boundary = await env.LEADERBOARD_DB.prepare(
      'SELECT MAX(player_uuid) AS last_uuid FROM leaderboard_players'
    ).first();
    return storage.transaction(async (transaction) => {
      const current = await transaction.get(JOB_KEY);
      const week = Math.floor((now() - Date.UTC(1970, 0, 5)) / (7 * 24 * 60 * 60_000));
      if (current?.status === 'running' && now() - current.startedAt < MAX_RUN_MS)
        return { started: false, busy: true };
      if (current?.week === week) return { started: false, alreadyStarted: true };
      const startedAt = now();
      const job = {
        status: 'running',
        week,
        startedAt,
        nextAt: startedAt + BATCH_PAUSE_MS,
        upperBound: boundary?.last_uuid || '',
        cursor: '',
        retryUuid: null,
        attempts: 0,
        processed: 0,
        updated: 0,
        unchanged: 0,
        conflicts: 0,
        failed: 0,
        serviceFailures: 0,
      };
      await transaction.put(JOB_KEY, job);
      await transaction.setAlarm(job.nextAt);
      return { started: true };
    });
  }

  async function batch() {
    const job = await storage.get(JOB_KEY);
    if (!job || job.status !== 'running') return;
    if (now() < job.nextAt) {
      await storage.setAlarm(job.nextAt);
      return;
    }
    if (!getRewardsAuthHeaders(env) || now() - job.startedAt >= MAX_RUN_MS) {
      job.status = 'stopped';
      job.lastError = getRewardsAuthHeaders(env) ? 'run-deadline' : 'missing-api-key';
      await save(job);
      report(job);
      return;
    }
    const rows = await env.LEADERBOARD_DB.prepare(
      `SELECT player_uuid, sets_unlocked, updated_at FROM leaderboard_players
       WHERE player_uuid > ? AND player_uuid <= ? AND created_at <= ?
       ORDER BY player_uuid LIMIT ?`
    )
      .bind(job.cursor, job.upperBound, new Date(job.startedAt).toISOString(), REFRESH_BATCH_SIZE)
      .all();
    for (let index = 0; index < rows.results.length; index++) {
      const player = rows.results[index];
      if (index) await sleep(REQUEST_PAUSE_MS);
      job.attempts = job.retryUuid === player.player_uuid ? job.attempts + 1 : 1;
      job.retryUuid = player.player_uuid;
      // Checkpoint before external I/O. A crash or duplicate alarm cannot turn
      // into rapid repeated requests; the next invocation observes nextAt.
      job.nextAt = now() + BATCH_PAUSE_MS;
      await save(job);
      let result;
      try {
        result = await lookupSets(env, player.player_uuid, transport, now);
      } catch {
        result = { error: 'request-or-response-failed', unavailable: true, delay: ERROR_PAUSE_MS };
      }
      if (result.error) {
        job.lastError = result.error;
        job.serviceFailures = result.unavailable ? job.serviceFailures + 1 : 0;
        if (job.attempts >= MAX_ATTEMPTS) {
          job.failed++;
          job.processed++;
          job.cursor = player.player_uuid;
          job.retryUuid = null;
          job.attempts = 0;
        }
        // Authentication failures or sustained outages stop this week's scan.
        // No subsequent player is requested until the cooldown has elapsed.
        if (result.blocked || job.serviceFailures >= 6) job.status = 'stopped';
        job.nextAt = now() + result.delay;
        await save(job);
        report(job);
        return;
      }
      if (result.count !== player.sets_unlocked) {
        const write = await env.LEADERBOARD_DB.prepare(
          `UPDATE leaderboard_players SET sets_unlocked = ?, updated_at = ?
           WHERE player_uuid = ? AND updated_at = ? AND sets_unlocked = ?`
        )
          .bind(
            result.count,
            new Date(now()).toISOString(),
            player.player_uuid,
            player.updated_at,
            player.sets_unlocked
          )
          .run();
        // A concurrent player lookup wins over this background job.
        if (Number(write.meta?.changes || 0)) job.updated++;
        else job.conflicts++;
      } else job.unchanged++;
      job.processed++;
      job.cursor = player.player_uuid;
      job.retryUuid = null;
      job.attempts = 0;
      job.serviceFailures = 0;
      delete job.lastError;
      job.nextAt = now() + BATCH_PAUSE_MS;
      await save(job);
    }
    if (rows.results.length < REFRESH_BATCH_SIZE || job.cursor === job.upperBound) {
      job.status = 'complete';
      job.completedAt = now();
    }
    job.nextAt = now() + BATCH_PAUSE_MS;
    await save(job);
    report(job);
  }

  async function alarm() {
    try {
      await batch();
    } catch {
      // Database/storage errors must not use the platform's rapid alarm retries.
      // The persisted cursor is safe to resume, including after a worker restart.
      const job = await storage.get(JOB_KEY);
      if (job?.status === 'running') {
        job.nextAt = Math.max(job.nextAt, now() + ERROR_PAUSE_MS);
        await save(job);
      }
      console.error('Weekly rewards refresh paused after a storage or database error.');
    }
  }

  return { start, alarm };
}
