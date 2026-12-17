import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginNavigation,
  finishNavigation,
  writeQueryString,
  getUsernameFromQuery,
} from '../public/js/features/url-state.js';

test('leaderboard URLs restore the route with or without a focused player', () => {
  const previousWindow = globalThis.window;
  try {
    for (const [search, expected] of [
      ['?leaderboard=&metric=seasonLevel&streamer=iskall85', 'leaderboard'],
      ['?leaderboard=&metric=vaultsJoined&streamer=hoy_82', 'leaderboard'],
      ['?leaderboard&metric=seasonLevel&streamer=iskall85', 'leaderboard'],
      ['?metric=vaultsJoined&streamer=hoy_82&leaderboard=', 'leaderboard'],
      ['?leaderboard=massuus&metric=seasonLevel&streamer=iskall85', 'leaderboard:massuus'],
      ['?leaderboard', 'leaderboard'],
      ['?user=massuus', 'massuus'],
    ]) {
      globalThis.window = { location: { pathname: '/', search } };
      assert.equal(getUsernameFromQuery(), expected, search);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('navigation pushes distinct destinations and preserves history during restoration', () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const entries = [];
  const location = { pathname: '/', search: '', hash: '' };
  globalThis.document = { querySelectorAll: () => [] };
  globalThis.window = {
    location,
    history: {
      pushState(_state, _title, url) {
        entries.push(url);
        location.search = url.includes('?') ? url.slice(url.indexOf('?')) : '';
      },
    },
  };
  try {
    beginNavigation();
    writeQueryString('user=Alice');
    writeQueryString('user=Alice');
    writeQueryString('leaderboard=&metric=seasonLevel&streamer=iskall85');
    assert.deepEqual(entries, [
      '/?user=Alice',
      '/?leaderboard=&metric=seasonLevel&streamer=iskall85',
    ]);

    const restored = beginNavigation({ restore: true });
    writeQueryString('leaderboard');
    assert.equal(location.search, '?leaderboard=&metric=seasonLevel&streamer=iskall85');
    finishNavigation(restored);
    writeQueryString('leaderboard=&metric=vaultsJoined&streamer=iskall85');
    assert.equal(entries.length, 3, 'Filters create history again after restoration');

    const stale = beginNavigation({ restore: true });
    const latest = beginNavigation({ restore: true });
    finishNavigation(stale);
    writeQueryString('user=Bob');
    assert.equal(entries.length, 3, 'An older render cannot end the current restoration');
    finishNavigation(latest);
    writeQueryString('');
    assert.equal(entries.at(-1), '/');
  } finally {
    beginNavigation();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
