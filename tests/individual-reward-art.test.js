import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { buildIndividualRewardArtIndex } from '../public/js/features/individual-reward-art.js';
import { loadSetArt } from '../public/js/features/set-art.js';
import { onRequest } from '../functions/api/sets.js';

globalThis.document = { getElementById: () => null, querySelector: () => null, title: '' };
const { renderSetsSection } = await import('../public/js/components/profile-sections.js');
delete globalThis.document;

const setArt = JSON.parse(
  readFileSync(new URL('../public/data/set-art.json', import.meta.url), 'utf8')
);
const missingIcons = {
  'the_vault:vault_stash/model/piggy_bank_white': '/img/piggy1.png',
  'the_vault:vault_stash/model/piggy_bank_pink': '/img/piggy2.png',
  'the_vault:vault_stash/model/festive_sack': '/img/festive-stash.png',
  'the_vault:gear/armor/grinchs_beard/helmet': '/img/iskall-beard.png',
  'the_vault:gear/armor/jelly_bean_crown/helmet': '/img/jelly-bean-crown.png',
  'the_vault:gear/sword/oblivion_saber': '/img/oblivion-saber.png',
  'the_vault:gear/wand/pride_keepers_wand': '/img/pride-keepers-wand.png',
  'the_vault:phoenix': '/img/Phoenix.gif',
};

function card(html, path) {
  const start = html.indexOf(`data-set-key="${path}"`);
  assert.notEqual(start, -1, `No individual card for ${path}`);
  return html.slice(start, html.indexOf('</article>', start));
}

test('all eight reported icons have exact local fallback artwork, even without the API', () => {
  const index = buildIndividualRewardArtIndex(setArt);
  for (const [path, image] of Object.entries(missingIcons)) {
    assert.equal(index.get(path), image, path);
    assert.ok(existsSync(new URL(`../public${image}`, import.meta.url)), image);
  }
});

test('individual cards use exact artwork, preserve model previews, and fall back safely', async (t) => {
  const local = {
    ...setArt,
    future: { label: 'New reward', image: '/img/future.png' },
    multi: { label: 'Multi reward', image: '/img/multi.png' },
    model: { image: '/img/should-not-replace-model.png' },
  };
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(
      url === '/api/sets'
        ? [
            { id: 'future', rewardPaths: ['the_vault:gear/sword/future'] },
            { id: 'multi', rewardPaths: ['the_vault:one', 'the_vault:two'] },
            { id: 'model', rewardPaths: ['the_vault:gear/sword/spring_sword'] },
          ]
        : local
    )
  );
  await loadSetArt();
  const html = renderSetsSection(['festive_stash'], '', new Set(), {
    'the_vault:stash': Object.keys(missingIcons),
    'the_vault:sword': ['the_vault:gear/sword/future', 'the_vault:gear/sword/spring_sword'],
    'the_vault:extra': ['the_vault:one', 'the_vault:unknown'],
  });
  for (const [path, image] of Object.entries(missingIcons)) {
    assert.ok(card(html, path).includes(`src="${image}"`), path);
    assert.match(card(html, path), /set-card__media-img is-active/);
  }
  assert.match(card(html, 'the_vault:gear/sword/future'), /src="\/img\/future.png"/);
  assert.match(card(html, 'the_vault:gear/sword/spring_sword'), /<reward-model-preview/);
  assert.doesNotMatch(card(html, 'the_vault:gear/sword/spring_sword'), /should-not-replace-model/);
  for (const path of ['the_vault:one', 'the_vault:unknown']) {
    assert.match(card(html, path), /src="\/img\/unknown_item.png"/);
    assert.doesNotMatch(card(html, path), /multi.png/);
  }
  assert.doesNotMatch(html, /data-set-key="the_vault:two"/);
});

test('sets API forwards only validated unique public item paths from the existing request', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json([
      {
        id: 'test',
        privateToken: 'SECRET',
        sets: {
          'the_vault:sword': [
            'the_vault:gear/sword/future',
            'the_vault:gear/sword/future',
            null,
            'invalid url',
          ],
          'the_vault:stash': ['the_vault:vault_stash/model/festive_sack'],
          ignored: { privateValue: 'SECRET' },
        },
      },
    ]);
  });
  const response = await onRequest({
    request: new Request('https://example.test/api/sets'),
    env: {},
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(requests, 1);
  assert.deepEqual(body[0].rewardPaths, [
    'the_vault:gear/sword/future',
    'the_vault:vault_stash/model/festive_sack',
  ]);
  assert.doesNotMatch(JSON.stringify(body), /SECRET|invalid url/);
});
