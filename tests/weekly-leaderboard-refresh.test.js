import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createWeeklyRefresh,
  REFRESH_BATCH_SIZE,
  BATCH_PAUSE_MS,
} from '../workers/leaderboard-snapshots/weekly-refresh.js';

const sqlite = await import('node:sqlite').catch(() => null);
const JOB_KEY = 'weekly-rewards-refresh';
const uuid = (id) => `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`;

function fixture(count = 12) {
  let time = Date.UTC(2026, 11, 28, 2);
  const values = new Map();
  const requests = [];
  const sleeps = [];
  const records = new Map(
    Array.from({ length: count }, (_, i) => [
      uuid(i + 1),
      {
        player_uuid: uuid(i + 1),
        sets_unlocked: 1,
        updated_at: '2026-12-01T00:00:00.000Z',
        created_at: '2026-12-01T00:00:00.000Z',
        player_name: `Player${i + 1}`,
        vault_hunters_tier: 'Vault Legend',
        iskall85_tier: 'Emerald',
      },
    ])
  );
  // Only the storage interface is mocked. Alarm calls use fresh runners each
  // time, so progress and cooldown must survive losing all in-memory state.
  const storage = {
    alarmAt: null,
    async get(key) {
      return structuredClone(values.get(key));
    },
    async put(key, value) {
      values.set(key, structuredClone(value));
    },
    async setAlarm(value) {
      this.alarmAt = value;
    },
    async deleteAlarm() {
      this.alarmAt = null;
    },
    async transaction(callback) {
      return callback(this);
    },
  };
  const db = {
    prepare(sql) {
      let args;
      return {
        bind(...values) {
          args = values;
          return this;
        },
        async first() {
          return { last_uuid: [...records.keys()].sort().at(-1) || null };
        },
        async all() {
          const [cursor, upperBound, cutoff, limit] = args;
          return {
            results: [...records.values()]
              .filter(
                (row) =>
                  row.player_uuid > cursor &&
                  row.player_uuid <= upperBound &&
                  row.created_at <= cutoff
              )
              .sort((a, b) => a.player_uuid.localeCompare(b.player_uuid))
              .slice(0, limit)
              .map((r) => ({ ...r })),
          };
        },
        async run() {
          assert.match(sql, /UPDATE leaderboard_players/);
          const [count, timestamp, id, previousTime, previousCount] = args;
          const row = records.get(id);
          if (!row || row.updated_at !== previousTime || row.sets_unlocked !== previousCount)
            return { meta: { changes: 0 } };
          row.sets_unlocked = count;
          row.updated_at = timestamp;
          return { meta: { changes: 1 } };
        },
      };
    },
  };
  const f = {
    storage,
    records,
    requests,
    sleeps,
    db,
    env: { REWARDS_API_KEY: 'test-secret', LEADERBOARD_DB: db },
    response: () => Response.json({ sets: ['one', 'two'] }),
    now: () => time,
    advance: (amount) => {
      time += amount;
    },
    job: () => storage.get(JOB_KEY),
    runner() {
      return createWeeklyRefresh(storage, f.env, {
        now: f.now,
        report() {},
        sleep: async (ms) => {
          sleeps.push(ms);
          time += ms;
        },
        transport: async (url, init) => {
          requests.push({ url, init, time });
          return f.response(url, init);
        },
      });
    },
    async alarm() {
      if (storage.alarmAt > time) time = storage.alarmAt;
      // Simulate an alarm firing, or the object restarting before its delivery.
      storage.alarmAt = null;
      await f.runner().alarm();
    },
  };
  return f;
}

test('weekly scan is bounded, paced, durable and does not change tiers or names', async () => {
  const f = fixture();
  assert.deepEqual(await f.runner().start(), { started: true });
  assert.equal(f.requests.length, 0);
  await f.runner().alarm(); // Too early: no request.
  assert.equal(f.requests.length, 0);
  await f.alarm();
  assert.equal(f.requests.length, REFRESH_BATCH_SIZE);
  assert.deepEqual(f.sleeps, [2000, 2000, 2000, 2000]);
  assert.equal((await f.job()).processed, 5);
  assert.equal(f.storage.alarmAt, f.now() + BATCH_PAUSE_MS);
  assert.deepEqual(await f.runner().start(), { started: false, busy: true });
  await f.alarm();
  await f.alarm();
  const job = await f.job();
  assert.equal(job.status, 'complete');
  assert.equal(job.processed, 12);
  assert.equal(job.updated, 12);
  assert.equal(f.storage.alarmAt, null);
  assert.equal(new Set(f.requests.map((request) => request.url)).size, 12);
  for (const row of f.records.values()) {
    assert.equal(row.sets_unlocked, 2);
    assert.equal(row.vault_hunters_tier, 'Vault Legend');
    assert.equal(row.iskall85_tier, 'Emerald');
    assert.match(row.player_name, /^Player/);
  }
  assert.deepEqual(await f.runner().start(), { started: false, alreadyStarted: true });
  f.advance(7 * 24 * 60 * 60_000);
  assert.deepEqual(await f.runner().start(), { started: true });
  await f.alarm();
  assert.equal((await f.job()).unchanged, 5);
});

test('rate limiting stops the batch and honors Retry-After before retrying the same player', async () => {
  const f = fixture(3);
  f.response = () => new Response(null, { status: 429, headers: { 'Retry-After': '3600' } });
  await f.runner().start();
  await f.alarm();
  assert.equal(f.requests.length, 1);
  assert.equal((await f.job()).processed, 0);
  assert.equal(f.storage.alarmAt, f.now() + 3600_000);
  await f.runner().alarm();
  assert.equal(f.requests.length, 1);
  f.response = () => Response.json({ sets: ['one', 'two', 'two'] });
  await f.alarm();
  assert.equal(f.requests[0].url, f.requests[1].url);
  assert.equal((await f.job()).processed, 3);
  assert.equal((await f.job()).status, 'complete');
});

test('HTTP-date Retry-After is respected and authentication errors halt the scan', async () => {
  const f = fixture(2);
  await f.runner().start();
  const retryAt = f.storage.alarmAt + 2 * 3600_000;
  f.response = () =>
    new Response(null, {
      status: 503,
      headers: { 'Retry-After': new Date(retryAt).toUTCString() },
    });
  await f.alarm();
  assert.equal(f.storage.alarmAt, retryAt);
  f.response = () => new Response(null, { status: 401 });
  await f.alarm();
  assert.equal((await f.job()).status, 'stopped');
  assert.equal(f.storage.alarmAt, null);
  assert.equal(f.records.get(uuid(1)).sets_unlocked, 1);
  assert.equal(f.records.get(uuid(2)).sets_unlocked, 1);
});

test('invalid responses and missing players keep previous counts; retries are bounded', async () => {
  const f = fixture(2);
  f.response = (url) =>
    url.endsWith(uuid(1)) ? new Response(null, { status: 404 }) : Response.json({ sets: [] });
  await f.runner().start();
  for (let i = 0; i < 3; i++) await f.alarm();
  assert.equal(f.records.get(uuid(1)).sets_unlocked, 1);
  assert.equal((await f.job()).failed, 1);
  await f.alarm();
  assert.equal(f.records.get(uuid(2)).sets_unlocked, 0);
  assert.equal((await f.job()).status, 'complete');
  const malformed = fixture(1);
  malformed.response = () => Response.json({ rewards: {} });
  await malformed.runner().start();
  await malformed.alarm();
  assert.equal(malformed.records.get(uuid(1)).sets_unlocked, 1);
  assert.equal((await malformed.job()).processed, 0);
  assert.ok(malformed.storage.alarmAt >= malformed.now() + 15 * 60_000);
});

test('concurrent profile lookups win and players added later wait for the next scan', async () => {
  const f = fixture(2);
  await f.runner().start();
  f.response = (url) => {
    if (url.endsWith(uuid(1))) {
      f.records.get(uuid(1)).sets_unlocked = 10;
      f.records.get(uuid(1)).updated_at = new Date(f.now()).toISOString();
    }
    return Response.json({ sets: ['one', 'two'] });
  };
  f.records.set(uuid(3), { ...f.records.get(uuid(2)), player_uuid: uuid(3) });
  await f.alarm();
  assert.equal(f.records.get(uuid(1)).sets_unlocked, 10);
  assert.equal((await f.job()).conflicts, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.records.get(uuid(3)).sets_unlocked, 1);
});

test('a sustained outage stops the scan without clearing any player data', async () => {
  const f = fixture(3);
  f.response = () => {
    throw new Error('Offline');
  };
  await f.runner().start();
  for (let i = 0; i < 6; i++) await f.alarm();
  assert.equal((await f.job()).status, 'stopped');
  assert.equal(f.requests.length, 6);
  assert.equal(f.storage.alarmAt, null);
  assert.ok([...f.records.values()].every((row) => row.sets_unlocked === 1));
});

test('missing credentials cannot start a scan', async () => {
  const f = fixture();
  delete f.env.REWARDS_API_KEY;
  await assert.rejects(() => f.runner().start(), /requires REWARDS_API_KEY/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.storage.alarmAt, null);
});

test('database failures pause durably and resume from the saved cursor', async (t) => {
  const f = fixture(2);
  await f.runner().start();
  const prepare = f.env.LEADERBOARD_DB.prepare;
  t.mock.method(console, 'error', () => {});
  f.env.LEADERBOARD_DB.prepare = () => {
    throw new Error('D1 unavailable');
  };
  await f.alarm();
  assert.equal(f.requests.length, 0);
  assert.equal((await f.job()).cursor, '');
  assert.equal(f.storage.alarmAt, f.now() + 15 * 60_000);
  f.env.LEADERBOARD_DB.prepare = prepare;
  await f.alarm();
  assert.equal((await f.job()).processed, 2);
  assert.equal((await f.job()).status, 'complete');
});

test('an unfinished scan stops after its deadline rather than running indefinitely', async () => {
  const f = fixture(2);
  await f.runner().start();
  f.advance(6 * 24 * 60 * 60_000);
  await f.alarm();
  assert.equal(f.requests.length, 0);
  assert.equal((await f.job()).status, 'stopped');
  assert.equal((await f.job()).lastError, 'run-deadline');
  assert.equal(f.storage.alarmAt, null);
});

test(
  'refresh SQL runs against SQLite and preserves an update made during lookup',
  { skip: !sqlite },
  async () => {
    const f = fixture(2);
    const database = new sqlite.DatabaseSync(':memory:');
    database.exec(`CREATE TABLE leaderboard_players (player_uuid TEXT PRIMARY KEY, sets_unlocked INTEGER,
    updated_at TEXT, created_at TEXT, player_name TEXT, vault_hunters_tier TEXT, iskall85_tier TEXT)`);
    for (const row of f.records.values())
      database
        .prepare('INSERT INTO leaderboard_players VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          row.player_uuid,
          row.sets_unlocked,
          row.updated_at,
          row.created_at,
          row.player_name,
          row.vault_hunters_tier,
          row.iskall85_tier
        );
    f.env.LEADERBOARD_DB = {
      prepare(sql) {
        const statement = database.prepare(sql);
        let args = [];
        return {
          bind(...values) {
            args = values;
            return this;
          },
          async first() {
            return statement.get(...args);
          },
          async all() {
            return { results: statement.all(...args) };
          },
          async run() {
            return { meta: statement.run(...args) };
          },
        };
      },
    };
    f.response = (url) => {
      if (url.endsWith(uuid(1)))
        database
          .prepare('UPDATE leaderboard_players SET sets_unlocked = 9 WHERE player_uuid = ?')
          .run(uuid(1));
      return Response.json({ sets: ['one', 'two'] });
    };
    try {
      await f.runner().start();
      await f.alarm();
      const rows = database.prepare('SELECT * FROM leaderboard_players ORDER BY player_uuid').all();
      assert.equal(rows[0].sets_unlocked, 9);
      assert.equal(rows[1].sets_unlocked, 2);
      assert.equal(rows[1].vault_hunters_tier, 'Vault Legend');
    } finally {
      database.close();
    }
  }
);

test('the weekly cron is additional to the existing snapshot publication schedule', () => {
  const config = readFileSync(
    new URL('../workers/leaderboard-snapshots/wrangler.jsonc', import.meta.url),
    'utf8'
  );
  assert.match(config, /"\*\/15 \* \* \* \*"/);
  assert.match(config, /"0 2 \* \* MON"/);
});
