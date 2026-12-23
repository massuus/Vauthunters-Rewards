import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  buildSnapshot,
  publishSnapshots,
  pruneSnapshots,
} from '../workers/leaderboard-snapshots/publish.js';
import {
  getSnapshotLeaderboardPage,
  getSnapshotProfileData,
  searchSnapshotPlayers,
  SNAPSHOT_MANIFEST_KEY,
} from '../functions/utils/leaderboard-snapshots.js';
import { onRequest } from '../functions/api/leaderboard.js';
import { onRequest as getSuggestions } from '../functions/api/players.js';

function bucketFake() {
  const entries = new Map();
  let serial = 0;
  return {
    entries,
    failKey: null,
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      return {
        etag: entry.etag,
        size: entry.body.length,
        async json() {
          return JSON.parse(entry.body);
        },
      };
    },
    async put(key, body, options = {}) {
      if (this.failKey && key.includes(this.failKey)) throw new Error('Simulated R2 failure');
      const existing = entries.get(key);
      if (options.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) return null;
      if (options.onlyIf?.etagDoesNotMatch === '*' && existing) return null;
      const entry = { body, etag: String(++serial), uploaded: new Date() };
      entries.set(key, entry);
      return { etag: entry.etag };
    },
    async list({ prefix, limit }) {
      return {
        objects: [...entries]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, limit)
          .map(([key, entry]) => ({ key, uploaded: entry.uploaded })),
      };
    },
    async delete(keys) {
      keys.forEach((key) => entries.delete(key));
    },
  };
}

async function seedBucket(snapshot, bucket = bucketFake()) {
  for (const { key, data } of snapshot.objects) await bucket.put(key, JSON.stringify(data));
  await bucket.put(SNAPSHOT_MANIFEST_KEY, JSON.stringify(snapshot.manifest));
  return bucket;
}

const companion = (i) => ({
  streamer_login: 'iskall85',
  twitch_name: `player${i}`,
  player_name: `skin${i}`,
  alias: i % 3 ? 'Same name' : null,
  minecraft_uuid: null,
  minecraft_name: `mc${i}`,
  season_level: Math.floor(i / 17),
  vaults_joined: Math.floor(i / 31),
  updated_at: '2026-09-11T00:00:00Z',
});

test('cold profile lookup keeps all companion ranks without per-object cache subrequests', async () => {
  const logins = [
    'iskall85',
    'hoy_82',
    'linahun',
    'mastercwg',
    'mayaicefire',
    'stressmonstah',
    'therealhellfirem4ge',
    'davy_dvde',
  ];
  const snapshot = buildSnapshot(
    [],
    logins.map((streamer_login) => ({
      ...companion(1),
      streamer_login,
    })),
    7
  );
  const bucket = await seedBucket(snapshot);
  let reads = 0;
  let activeReads = 0;
  let peakReads = 0;
  const originalGet = bucket.get.bind(bucket);
  bucket.get = async (key) => {
    reads++;
    activeReads++;
    peakReads = Math.max(peakReads, activeReads);
    try {
      await new Promise(setImmediate);
      return await originalGet(key);
    } finally {
      activeReads--;
    }
  };
  const originalCaches = globalThis.caches;
  let cacheCalls = 0;
  globalThis.caches = {
    default: {
      async match() {
        cacheCalls++;
        return null;
      },
      async put() {
        cacheCalls++;
      },
    },
  };
  try {
    const profile = await getSnapshotProfileData(
      { LEADERBOARD_SNAPSHOTS: bucket },
      { twitchName: 'player1' },
      'https://cold-cache.test'
    );
    assert.equal(profile.companionStats.length, logins.length);
    assert.ok(profile.companionStats.every((row) => row.seasonLevelRank && row.vaultsJoinedRank));
    assert.equal(cacheCalls, 0);
    assert.equal(reads, 2, 'Only the manifest and one profile shard are read');
    assert.equal(peakReads, 1, 'A single-identity lookup needs no board fan-out');
    assert.deepEqual(
      profile.companionStats.map((row) => row.streamer),
      snapshot.manifest.streamers.map((row) => row.login)
    );
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('snapshot pages handle chunk boundaries, tied focus, unknown names, and zero D1 reads', async () => {
  const snapshot = buildSnapshot(
    [
      {
        player_uuid: 'uuid500',
        player_name: 'mc500',
        sets_unlocked: 12,
        vault_hunters_tier: 'Gold',
        iskall85_tier: null,
        updated_at: '2026-09-11T00:00:00Z',
      },
    ],
    Array.from({ length: 1000 }, (_, i) => companion(i)),
    7
  );
  const bucket = await seedBucket(snapshot);
  const env = {
    LEADERBOARD_SNAPSHOTS: bucket,
    LEADERBOARD_DB: {
      prepare() {
        throw new Error('Public snapshot reads must never touch D1');
      },
    },
  };
  const all = snapshot.objects
    .filter((o) => /seasonLevel\/iskall85\/\d+\.json$/.test(o.key))
    .flatMap((o) => o.data);
  for (const offset of [0, 245, 250, 450, 999, 1000, 999999]) {
    const page = await getSnapshotLeaderboardPage(
      env,
      { streamer: 'iskall85', offset, limit: 20 },
      'seasonLevel',
      'https://example.test'
    );
    assert.deepEqual(page.players, all.slice(offset, offset + 20));
    assert.equal(page.total, 1000);
    assert.equal(page.hasMore, offset + page.players.length < 1000);
    assert.equal(page.snapshotGeneratedAt, snapshot.manifest.generatedAt);
  }
  const focus = await getSnapshotLeaderboardPage(
    env,
    { streamer: 'iskall85', targetPlayer: 'MC500', limit: 10 },
    'seasonLevel',
    'https://example.test'
  );
  assert.equal(focus.focusPlayer.twitchName, 'player500');
  assert.ok(
    focus.players.some((p) => p.twitchName === 'player500'),
    'focus remains visible inside a tie'
  );
  const missing = await getSnapshotLeaderboardPage(
    env,
    { streamer: 'missing', targetPlayer: '__proto__' },
    'seasonLevel',
    'https://example.test'
  );
  assert.deepEqual(missing.players, []);
  assert.equal(missing.focusPlayer, null);
  const unlocks = await getSnapshotLeaderboardPage(env, {}, 'setsUnlocked', 'https://example.test');
  assert.equal(unlocks.total, 1);
  const profile = await getSnapshotProfileData(
    env,
    { minecraftUUID: 'uuid500', minecraftName: 'mc500', twitchName: 'player500' },
    'https://example.test'
  );
  assert.equal(profile.leaderboardPlace.rank, 1);
  assert.equal(profile.companionStats[0].streamer, 'iskall85');
  assert.equal(profile.companionStats[0].twitchName, 'player500');
  assert.ok(profile.companionStats[0].seasonLevelRank > 0);
  assert.ok(profile.companionStats[0].vaultsJoinedRank > 0);
  const borrowedSkinProfile = await getSnapshotProfileData(
    env,
    { minecraftName: 'skin500' },
    'https://example.test'
  );
  assert.deepEqual(
    borrowedSkinProfile.companionStats,
    [],
    'a cosmetic skin name must not establish ownership of the companion Twitch account'
  );
  const suggestions = await searchSnapshotPlayers(env, 'mc500', 'https://example.test');
  assert.equal(suggestions[0].searchValue, 'mc500');
  const suggestionResponse = await getSuggestions({
    env,
    request: new Request('https://example.test/api/players?q=MC500'),
  });
  assert.equal(suggestionResponse.status, 200);
  assert.equal((await suggestionResponse.json()).players[0].searchValue, 'mc500');
  const response = await onRequest({
    env,
    request: new Request('https://example.test/api/leaderboard?metric=seasonLevel'),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).snapshotGeneratedAt, snapshot.manifest.generatedAt);
  const unavailable = await onRequest({
    env: { ...env, LEADERBOARD_SNAPSHOTS: bucketFake() },
    request: new Request('https://example.test/api/leaderboard?metric=seasonLevel'),
  });
  assert.equal(unavailable.status, 503, 'missing snapshots do not silently fall back to D1');
});

const sqlite = await import('node:sqlite').catch(() => null);
test('missing combined snapshot never falls back to database scans', async () => {
  const snapshot = buildSnapshot([], [], 1);
  delete snapshot.manifest.boards.combinedLevel;
  const env = {
    LEADERBOARD_SNAPSHOTS: await seedBucket(snapshot),
    LEADERBOARD_DB: {
      prepare() {
        throw new Error('Unexpected database query');
      },
    },
  };
  await assert.rejects(
    getSnapshotLeaderboardPage(env, { limit: 5 }, 'combinedLevel', 'https://example.test'),
    (error) => error.status === 503 && /being prepared/.test(error.message)
  );
});

test(
  'snapshot SQL migrations, global ranking parity, change detection, and failed publication',
  { skip: !sqlite },
  async () => {
    const database = new sqlite.DatabaseSync(':memory:');
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(migrations)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      database.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    const insert = database.prepare(`INSERT INTO companion_leaderboard_players
    (streamer_login,twitch_name,player_name,alias,season_level,vaults_joined,updated_at,created_at)
    VALUES ('iskall85',?,?,?,?,?,'2026-09-11','2026-09-11')`);
    for (let i = 0; i < 9000; i++) {
      const row = companion(i);
      insert.run(row.twitch_name, row.player_name, row.alias, row.season_level, row.vaults_joined);
    }
    const unlockInsert = database.prepare(`INSERT INTO leaderboard_players
    (player_uuid,player_name,sets_unlocked,updated_at,created_at) VALUES (?,?,?,?,'2026-09-01')`);
    for (let i = 0; i < 3000; i++)
      unlockInsert.run(
        `uuid${i}`,
        `Player${i}`,
        Math.floor(i / 17),
        `2026-09-${String(1 + (i % 9)).padStart(2, '0')}`
      );
    let revisionReads = 0;
    let fullExports = 0;
    const env = {
      LEADERBOARD_SNAPSHOTS: bucketFake(),
      LEADERBOARD_DB: {
        prepare(sql) {
          return {
            sql,
            async first() {
              revisionReads++;
              return database.prepare(sql).get();
            },
          };
        },
        async batch(statements) {
          fullExports++;
          return statements.map((s) => ({ results: database.prepare(s.sql).all() }));
        },
      },
    };
    try {
      const published = await publishSnapshots(env);
      assert.equal(published.changed, true);
      assert.equal(
        JSON.parse(env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body).format,
        4
      );
      assert.equal(fullExports, 1);
      for (const [metric, primary, secondary] of [
        ['seasonLevel', 'season_level', 'vaults_joined'],
        ['vaultsJoined', 'vaults_joined', 'season_level'],
      ]) {
        const expected = database
          .prepare(
            `SELECT twitch_name, RANK() OVER (ORDER BY ${primary} DESC) AS rank
        FROM companion_leaderboard_players ORDER BY ${primary} DESC, ${secondary} DESC,
        COALESCE(alias,twitch_name) COLLATE NOCASE, twitch_name`
          )
          .all();
        for (const offset of [0, 245, 4500, 8990]) {
          const page = await getSnapshotLeaderboardPage(
            env,
            { streamer: 'iskall85', limit: 20, offset },
            metric,
            'https://example.test'
          );
          assert.deepEqual(
            page.players.map((p) => [p.twitchName, p.rank]),
            expected.slice(offset, offset + 20).map((p) => [p.twitch_name, p.rank])
          );
        }
      }
      const expected = database
        .prepare(
          `SELECT player_uuid, RANK() OVER (ORDER BY sets_unlocked DESC) AS rank
      FROM leaderboard_players WHERE sets_unlocked > 0 ORDER BY sets_unlocked DESC, updated_at ASC,
      player_name COLLATE NOCASE, player_uuid`
        )
        .all();
      const page = await getSnapshotLeaderboardPage(
        env,
        { offset: 245, limit: 20 },
        'setsUnlocked',
        'https://example.test'
      );
      assert.deepEqual(
        page.players.map((p) => [p.playerUUID, p.rank]),
        expected.slice(245, 265).map((p) => [p.player_uuid, p.rank])
      );
      const focused = await getSnapshotLeaderboardPage(
        env,
        { targetPlayer: 'UUID500', limit: 1 },
        'setsUnlocked',
        'https://example.test'
      );
      assert.equal(focused.focusPlayer.playerUUID, 'uuid500');
      assert.equal(focused.limit, 5);

      const oldPointer = env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body;
      assert.equal((await publishSnapshots(env)).changed, false);
      assert.equal(fullExports, 1, 'idle tick must not scan player tables');
      assert.equal(revisionReads, 2);
      const oldManifest = JSON.parse(oldPointer);
      delete oldManifest.profileVersion;
      await env.LEADERBOARD_SNAPSHOTS.put(SNAPSHOT_MANIFEST_KEY, JSON.stringify(oldManifest));
      assert.equal(
        (await publishSnapshots(env)).changed,
        true,
        'an unchanged database must still upgrade snapshots without the profile fast path'
      );
      const oldOrder = JSON.parse(
        env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body
      );
      delete oldOrder.unlockOrderVersion;
      await env.LEADERBOARD_SNAPSHOTS.put(SNAPSHOT_MANIFEST_KEY, JSON.stringify(oldOrder));
      assert.equal(
        (await publishSnapshots(env)).changed,
        true,
        'old tie-order snapshots rebuild even when no player data changed'
      );
      const previousStats = JSON.parse(
        env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body
      );
      previousStats.statsVersion = 2;
      await env.LEADERBOARD_SNAPSHOTS.put(SNAPSHOT_MANIFEST_KEY, JSON.stringify(previousStats));
      assert.equal(
        (await publishSnapshots(env)).changed,
        true,
        'an unchanged database must regenerate older stats to include level-vault graph data'
      );
      const missingCombined = JSON.parse(
        env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body
      );
      delete missingCombined.boards.combinedLevel;
      await env.LEADERBOARD_SNAPSHOTS.put(SNAPSHOT_MANIFEST_KEY, JSON.stringify(missingCombined));
      assert.equal(
        (await publishSnapshots(env)).changed,
        true,
        'unchanged database must rebuild a snapshot missing the combined leaderboard'
      );
      const combinedPage = await getSnapshotLeaderboardPage(
        env,
        { limit: 5 },
        'combinedLevel',
        'https://example.test'
      );
      assert.equal(combinedPage.players.length, 5);
      const exportsAfterRepair = fullExports;
      assert.equal((await publishSnapshots(env)).changed, false);
      assert.equal(fullExports, exportsAfterRepair, 'repair must not cause repeated full exports');
      const upgradedPointer = env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body;
      database.exec(
        "UPDATE leaderboard_players SET source = 'import'; UPDATE companion_leaderboard_players SET alias = alias"
      );
      assert.equal(
        (await publishSnapshots(env)).changed,
        false,
        'irrelevant/no-op SQL updates do not dirty the snapshot'
      );
      database.exec(
        "UPDATE companion_leaderboard_players SET minecraft_name = 'NewName' WHERE twitch_name = 'player0'"
      );
      env.LEADERBOARD_SNAPSHOTS.failKey = '/names.json';
      await assert.rejects(publishSnapshots(env), /Simulated R2 failure/);
      assert.equal(
        env.LEADERBOARD_SNAPSHOTS.entries.get(SNAPSHOT_MANIFEST_KEY).body,
        upgradedPointer
      );
      env.LEADERBOARD_SNAPSHOTS.failKey = null;
      database.exec("DELETE FROM leaderboard_players WHERE player_uuid = 'uuid500'");
      assert.equal((await publishSnapshots(env)).changed, true);
      const name = await getSnapshotLeaderboardPage(
        env,
        { streamer: 'iskall85', targetPlayer: 'NewName' },
        'seasonLevel',
        'https://example.test'
      );
      assert.equal(name.focusPlayer.twitchName, 'player0');
    } finally {
      database.close();
    }
  }
);

test('conditional publication cannot replace a newer manifest; cleanup retains active old data', async () => {
  const bucket = bucketFake();
  const first = buildSnapshot([], [companion(1)], 1);
  await seedBucket(first, bucket);
  const put = bucket.put.bind(bucket);
  bucket.put = async (key, body, options) => {
    if (key === SNAPSHOT_MANIFEST_KEY && options?.onlyIf) {
      await put(key, JSON.stringify({ ...first.manifest, revision: 3 }));
    }
    return put(key, body, options);
  };
  const result = await publishSnapshots({
    LEADERBOARD_SNAPSHOTS: bucket,
    LEADERBOARD_DB: {
      prepare() {
        return {
          async first() {
            return { revision: 2 };
          },
        };
      },
      async batch() {
        return [{ results: [{ revision: 2 }] }, { results: [] }, { results: [companion(2)] }];
      },
    },
  });
  assert.equal(result.changed, false);
  assert.equal((await (await bucket.get(SNAPSHOT_MANIFEST_KEY)).json()).revision, 3);
  for (const entry of bucket.entries.values()) entry.uploaded = new Date('2020-01-01');
  await pruneSnapshots(bucket);
  assert.ok(
    first.objects.every((object) => bucket.entries.has(object.key)),
    'active data never expires'
  );
  assert.equal(bucket.entries.size, first.objects.length + 1, 'orphaned objects are removed');
});

test('profile shards match legacy board lookups for identities, ranks, and missing players', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    ...companion(i),
    streamer_login: i % 2 ? 'iskall85' : 'other',
    minecraft_uuid: `uuid${i}`,
  }));
  const snapshot = buildSnapshot(
    [
      { player_uuid: 'uuid5', player_name: 'mc5', sets_unlocked: 12 },
      { player_uuid: 'unrelated', player_name: 'player5', sets_unlocked: 9 },
    ],
    rows,
    1
  );
  const fast = await seedBucket(snapshot);
  const legacy = await seedBucket({
    ...snapshot,
    manifest: { ...snapshot.manifest, profileVersion: undefined },
  });
  for (const identifiers of [
    { minecraftUUID: 'uuid5', minecraftName: 'MC5', twitchName: 'player5' },
    { minecraftName: 'MC5' },
    { twitchName: 'PLAYER5' },
    { minecraftName: 'skin5' },
    { minecraftName: 'Same name' },
    { minecraftUUID: 'uuid2', minecraftName: 'mc2', twitchName: 'player5' },
    { minecraftName: '__proto__' },
    { minecraftName: 'missing' },
    {},
  ]) {
    assert.deepEqual(
      await getSnapshotProfileData(
        { LEADERBOARD_SNAPSHOTS: fast },
        identifiers,
        'https://example.test'
      ),
      await getSnapshotProfileData(
        { LEADERBOARD_SNAPSHOTS: legacy },
        identifiers,
        'https://example.test'
      ),
      JSON.stringify(identifiers)
    );
  }
  let reads = 0;
  const get = fast.get.bind(fast);
  fast.get = (key) => {
    reads++;
    return get(key);
  };
  await getSnapshotProfileData(
    { LEADERBOARD_SNAPSHOTS: fast },
    { minecraftUUID: 'uuid5', minecraftName: 'mc5', twitchName: 'player5' },
    'https://example.test'
  );
  assert.ok(reads <= 4, `Three identifiers require at most four R2 reads, got ${reads}`);
});

test('memorial legends are separate from competitive unlock snapshots and ranks', async () => {
  const names = ['DuckFromHell', 'KINGODOGO', '20darkking', 'ActivePlayer'];
  const snapshot = buildSnapshot(
    names.map((name, index) => ({
      player_uuid: `memorial-${index}`,
      player_name: name,
      sets_unlocked: index < 3 ? 100 : 10,
    })),
    [],
    8
  );
  const bucket = await seedBucket(snapshot);
  const page = await getSnapshotLeaderboardPage(
    { LEADERBOARD_SNAPSHOTS: bucket },
    { limit: 10 },
    'setsUnlocked',
    'https://memorial.test'
  );
  assert.equal(page.total, 1);
  assert.deepEqual(
    page.players.map((player) => [player.playerNickname, player.rank]),
    [['ActivePlayer', 1]]
  );
});

test('legacy snapshots exclude memorial players across chunks, ties, and focused pages', async () => {
  const bucket = bucketFake();
  const prefix = 'leaderboards/v1/data/legacy-memorial/';
  const rows = Array.from({ length: 256 }, (_, index) => ({
    playerNickname:
      { 0: 'duckfromhell', 249: 'KINGODOGO', 251: '20darkking' }[index] || `Player${index}`,
    setsUnlocked: index === 250 ? 751 : 1000 - index,
    rank: index === 250 ? 250 : index + 1,
  }));
  await bucket.put(
    SNAPSHOT_MANIFEST_KEY,
    JSON.stringify({
      schema: 1,
      prefix,
      boards: { setsUnlocked: { total: rows.length } },
    })
  );
  await bucket.put(
    `${prefix}setsUnlocked/names.json`,
    JSON.stringify(
      Object.fromEntries(rows.map((row, index) => [row.playerNickname.toLowerCase(), index]))
    )
  );
  for (let index = 0; index < rows.length; index += 250)
    await bucket.put(
      `${prefix}setsUnlocked/${index / 250}.json`,
      JSON.stringify(rows.slice(index, index + 250))
    );
  const env = { LEADERBOARD_SNAPSHOTS: bucket };
  const page = await getSnapshotLeaderboardPage(
    env,
    { offset: 247, limit: 5 },
    'setsUnlocked',
    'https://legacy.test'
  );
  assert.equal(page.total, 253);
  assert.deepEqual(
    page.players.map((row) => [row.playerNickname, row.rank]),
    [
      ['Player248', 248],
      ['Player250', 249],
      ['Player252', 250],
      ['Player253', 251],
      ['Player254', 252],
    ]
  );
  assert.equal(page.nextOffset, 252);
  assert.equal(page.hasMore, true);
  const focused = await getSnapshotLeaderboardPage(
    env,
    { targetPlayer: 'Player252', limit: 5 },
    'setsUnlocked',
    'https://legacy.test'
  );
  assert.equal(focused.focusPlayer.playerNickname, 'Player252');
  const memorial = await getSnapshotLeaderboardPage(
    env,
    { targetPlayer: 'duckfromhell' },
    'setsUnlocked',
    'https://legacy.test'
  );
  assert.equal(memorial.focusPlayer, null);
  assert.equal(memorial.players[0].rank, 1);
  assert.equal(memorial.players[0].playerNickname, 'Player1');
});

test('tied unlock scores show oldest updates first while keeping shared ranks and name fallback', async () => {
  const rows = [
    { player_uuid: 'new', player_name: 'Alpha', sets_unlocked: 10, updated_at: '2026-12-20' },
    { player_uuid: 'old-z', player_name: 'Zulu', sets_unlocked: 10, updated_at: '2026-12-01' },
    { player_uuid: 'old-a', player_name: 'alpha', sets_unlocked: 10, updated_at: '2026-12-01' },
    { player_uuid: 'lower', player_name: 'Lower', sets_unlocked: 9, updated_at: '2026-01-01' },
  ];
  const env = { LEADERBOARD_SNAPSHOTS: await seedBucket(buildSnapshot(rows, [], 1)) };
  const page = await getSnapshotLeaderboardPage(
    env,
    { limit: 5 },
    'setsUnlocked',
    'https://example.test'
  );
  assert.deepEqual(
    page.players.map((player) => [player.playerUUID, player.rank]),
    [
      ['old-a', 1],
      ['old-z', 1],
      ['new', 1],
      ['lower', 4],
    ]
  );
});
