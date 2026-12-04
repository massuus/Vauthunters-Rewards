import { isLegend } from '../public/js/data/legends.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = (
  await readFile(new URL('../public/js/components/recent-section.js', import.meta.url), 'utf8')
)
  .replace(/^import[\s\S]*?;\s*/gm, '')
  .replaceAll('export ', '');

function fixture({ home = true } = {}) {
  const classes = new Set(['hidden']);
  const context = vm.createContext({
    renderLegendsMemorial: () => '<section>Memorial</section>',
    isLegend,
    showHomeDashboard() {},
    hideHomeDashboard() {},
    usernameInput: { value: home ? '' : 'Alice' },
    resultContainer: { classList: { contains: () => home } },
    recentContainer: {
      innerHTML: '',
      classList: {
        add: (value) => classes.add(value),
        remove: (value) => classes.delete(value),
      },
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    getRecentUsers: () => (home ? [] : [{ name: 'Alice' }]),
    escapeHtml: (value) => value,
    proxiedImageUrl: (value) => value,
    getBestPatreonTier: () => null,
    DEFAULT_FAVICON: '',
    loadTemplate: async () => 'template',
    renderTemplate: (_template, data) => JSON.stringify(data),
  });
  vm.runInContext(source, context);
  return { context, classes };
}

test('leaving home removes dashboard rankings before the next page loads', () => {
  const { context, classes } = fixture();
  classes.delete('hidden');
  context.recentContainer.innerHTML = '<div class="home-rankings">Home rankings</div>';
  context.recentContainer.querySelector = (selector) => (selector === '.home-rankings' ? {} : null);
  context.cancelRecentSectionRender();
  assert.equal(context.recentContainer.innerHTML, '');
  assert.equal(classes.has('hidden'), true);
});

test('home recents and layout appear together before slow rankings finish', async () => {
  const { context, classes } = fixture();
  context.getRecentUsers = () => [{ name: 'Alice' }];
  context.loadTemplate = async (name) => name;
  context.renderTemplate = (name, data) => `${name}:${data.buttons}:${data.leaderboardSection}`;
  let shown = false;
  context.showHomeDashboard = () => {
    shown = true;
    assert.match(context.recentContainer.innerHTML, /^home-recent-section:/);
    assert.match(context.recentContainer.innerHTML, /Alice/);
  };
  const releases = [];
  context.fetchLeaderboardPage = () => new Promise((resolve) => releases.push(resolve));
  const pending = context.renderRecentSection();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shown, true);
  assert.equal(classes.has('hidden'), false);
  releases.forEach((release) => release({ players: [] }));
  await pending;
});

test('delayed home leaderboard cannot reappear after navigating away', async () => {
  const { context, classes } = fixture();
  const releases = [];
  context.fetchLeaderboardPage = () =>
    new Promise((resolve) => {
      releases.push(resolve);
    });
  const pending = context.renderRecentSection();
  context.usernameInput.value = 'leaderboard';
  context.cancelRecentSectionRender();
  context.recentContainer.innerHTML = 'New page state';
  releases.forEach((release) =>
    release({ players: [{ playerNickname: 'Alice', seasonLevel: 1 }] })
  );
  await pending;
  assert.equal(context.recentContainer.innerHTML, 'New page state');
  assert.equal(classes.has('hidden'), true);
});

test('delayed profile recents cannot commit after their navigation is cancelled', async () => {
  const { context, classes } = fixture({ home: false });
  let release;
  context.loadTemplate = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const controller = new AbortController();
  const pending = context.renderRecentSection({ signal: controller.signal });
  controller.abort();
  context.recentContainer.innerHTML = 'New page state';
  release('template');
  await pending;
  assert.equal(context.recentContainer.innerHTML, 'New page state');
  assert.equal(classes.has('hidden'), true);
});

test('recent search chips that do not fit are hidden and restored when space returns', () => {
  const items = [80, 90, 100].map((width) => ({
    hidden: false,
    addEventListener() {},
    getAttribute: () => 'Alice',
    getBoundingClientRect: () => ({ width }),
  }));
  const grid = {
    clientWidth: 170,
    querySelectorAll: () => items,
  };
  let resize;
  let nextFrame;
  const context = vm.createContext({
    requestAnimationFrame(callback) {
      nextFrame = callback;
      return 1;
    },
    cancelAnimationFrame() {
      nextFrame = null;
    },
    recentContainer: {
      querySelector: () => grid,
      querySelectorAll: () => items,
    },
    getComputedStyle: () => ({ columnGap: '8px' }),
    ResizeObserver: class {
      constructor(callback) {
        resize = callback;
      }

      observe() {}
      disconnect() {}
    },
  });
  vm.runInContext(source, context);
  context.bindRecentHandlers();
  assert.deepEqual(
    items.map((item) => item.hidden),
    [false, true, true]
  );
  grid.clientWidth = 300;
  resize();
  assert.deepEqual(
    items.map((item) => item.hidden),
    [false, true, true],
    'observer delivery does not mutate layout'
  );
  nextFrame();
  assert.deepEqual(
    items.map((item) => item.hidden),
    [false, false, false]
  );
  resize();
  context.bindRecentHandlers();
  assert.equal(nextFrame, null, 'rebinding cancels pending work on the old grid');
});

test('startup lets a preset route own its recent-section rendering', async () => {
  let recents = 0;
  let submissions = 0;
  const context = vm.createContext({
    navigator: {},
    usernameInput: {},
    document: {
      getElementById: () => ({
        dispatchEvent() {
          submissions += 1;
        },
      }),
    },
    Event,
    initializeErrorHandlers() {},
    initRewardModelPreviews() {},
    initSeasonalThemes() {},
    initializeSearch() {},
    initPlayerSuggestions() {},
    initNavigation() {},
    initPWAInstall() {},
    initSupportPopup() {},
    initPressFeedback() {},
    preloadTemplates: async () => {},
    getUsernameFromQuery: () => 'leaderboard',
    renderRecentSection: async () => {
      recents += 1;
    },
  });
  const app = await readFile(new URL('../public/js/core/app.js', import.meta.url), 'utf8');
  vm.runInContext(
    app.split('// Initialize the app\n')[0].replace(/^import[\s\S]*?;\s*/gm, ''),
    context
  );
  await context.initializeApp();
  assert.equal(submissions, 1);
  assert.equal(recents, 0);
  context.getUsernameFromQuery = () => '';
  await context.initializeApp();
  assert.equal(recents, 1);
});

test('home unlock rankings exclude memorial members even from older cached results', async () => {
  const { context } = fixture();
  context.fetchLeaderboardPage = async () => ({
    players: [
      ...['DuckFromHell', 'KINGODOGO', '20darkking'].map((playerNickname) => ({
        playerNickname,
        setsUnlocked: 100,
        seasonLevel: 10,
      })),
      ...Array.from({ length: 5 }, (_, index) => ({
        playerNickname: `Active${index}`,
        setsUnlocked: 60 - index,
        seasonLevel: 10,
        rank: index + 4,
      })),
    ],
  });
  const html = await context.renderHomeLeaderboardSection();
  const unlocks = html.split('<div class="home-rankings">')[1].split('</section>')[0];
  assert.doesNotMatch(unlocks, /DuckFromHell|KINGODOGO|20darkking/);
  assert.equal((unlocks.match(/home-ranking__row"/g) || []).length, 5);
  assert.match(unlocks, /#1<\/span>/);
  assert.match(unlocks, /Active4/);
});
