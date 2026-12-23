import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { bindCodeRedeemHandlers } from '../public/js/components/special-pages/codes-page.js';

test('home redemption shares pending, login, feedback, and navigation cancellation behavior', async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let destination;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: {
        assign: (url) => {
          destination = url;
        },
      },
    },
  });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  });
  const status = { textContent: '' };
  const readout = { hidden: true, textContent: '' };
  const actions = { hidden: true };
  const reveal = { setAttribute() {}, addEventListener() {} };
  const elements = {
    '[data-home-redeem-status]': status,
    '[data-home-code-value]': readout,
    '[data-home-code-actions]': actions,
    '[data-home-reveal-code]': reveal,
  };
  const card = { querySelector: (selector) => elements[selector] };
  const button = {
    disabled: false,
    closest: (selector) => {
      assert.equal(selector, '.home-code-reward');
      return card;
    },
    getAttribute: () => 'Linahun-LCL2',
    setAttribute() {},
    removeAttribute() {},
    addEventListener(_type, callback) {
      this.click = callback;
    },
  };
  const context = vm.createContext({ bindCodeRedeemHandlers });
  const source = await readFile(
    new URL('../public/js/components/home-dashboard.js', import.meta.url),
    'utf8'
  );
  vm.runInContext(source.replace(/^import[\s\S]*?;\s*/gm, '').replaceAll('export ', ''), context);
  const controller = new AbortController();
  context.bindHomeCodeHandlers(
    {
      querySelectorAll: (selector) => (selector === '[data-redeem-code]' ? [button] : []),
    },
    controller.signal
  );
  let finish;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const pending = button.click();
  await button.click();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/rewards/redeem');
  assert.deepEqual(JSON.parse(requests[0].init.body), { code: 'Linahun-LCL2' });
  assert.equal(requests[0].init.signal, controller.signal);
  assert.equal(button.disabled, true);
  assert.equal(actions.hidden, true);
  assert.equal(readout.hidden, true);
  assert.equal(readout.textContent, '');
  finish(Response.json({ message: 'TestPlayer redeemed this reward successfully.' }));
  await pending;
  assert.equal(status.textContent, 'TestPlayer redeemed this reward successfully.');
  assert.equal(button.disabled, false);
  const login = button.click();
  finish(Response.json({}, { status: 401 }));
  await login;
  assert.equal(destination, '/api/auth/rewards/login?returnTo=%2F');
  destination = null;
  const failed = button.click();
  finish(Response.json({ error: 'TestPlayer has already claimed this reward.' }, { status: 400 }));
  await failed;
  assert.equal(status.textContent, 'TestPlayer has already claimed this reward.');
  const abandoned = button.click();
  const pendingStatus = status.textContent;
  controller.abort();
  finish(Response.json({}, { status: 401 }));
  await abandoned;
  assert.equal(destination, null);
  assert.equal(status.textContent, pendingStatus);
});

test('home reward cards offer redemption without reveal or manual code controls', async () => {
  const context = vm.createContext({
    escapeHtml: (value) => value,
    proxiedImageUrl: (value) => value,
  });
  const source = await readFile(
    new URL('../public/js/components/home-dashboard.js', import.meta.url),
    'utf8'
  );
  vm.runInContext(source.replace(/^import[\s\S]*?;\s*/gm, '').replaceAll('export ', ''), context);
  const html = context.renderHomeCodeReward({
    code: 'test-code',
    name: 'Test',
    vodUrl: 'https://www.twitch.tv/videos/123',
  });
  assert.match(html, /data-redeem-code="test-code">Redeem here/);
  assert.match(html, /Go to stream/);
  assert.doesNotMatch(
    html,
    /Show code|Copy &amp; redeem|Redeem code|data-home-reveal-code|data-home-code-value|data-home-code-actions/
  );
});

test('home sidebar chooses active codes or new rewards, without fetching both lists', async () => {
  const source = await readFile(
    new URL('../public/js/components/home-dashboard.js', import.meta.url),
    'utf8'
  );
  for (const scenario of ['active', 'expired', 'empty', 'unavailable']) {
    const nodes = Object.fromEntries(
      [
        'data-home-rewards-loading',
        'data-home-codes',
        'data-home-new-rewards',
        'data-home-rewards',
      ].map((key) => [`[${key}]`, { hidden: key !== 'data-home-rewards-loading', innerHTML: '' }])
    );
    const panel = { setAttribute() {}, querySelector: (selector) => nodes[selector] };
    const requests = [];
    const context = vm.createContext({
      AbortController,
      document: {
        hidden: true,
        body: { classList: { add() {}, remove() {} } },
        querySelectorAll: () => [],
        querySelector: () => ({ append() {} }),
        createElement: () => panel,
      },
      clearInterval() {},
      setInterval() {},
      fetchCodesData: async () => {
        if (scenario === 'unavailable') throw new Error('Offline');
        return scenario === 'empty'
          ? []
          : [{ code: 'test-code', name: 'Code reward', expires: scenario }];
      },
      isCodeExpired: (expiry) => expiry === 'expired',
      bindCodeRedeemHandlers() {},
      showLoginRedemptionResult() {},
      escapeHtml: (value) => value,
      proxiedImageUrl: (value) => value,
      fetch: async (url) => {
        requests.push(url);
        return Response.json(
          url.startsWith('/api/sets')
            ? [{ id: 'new', displayName: 'New reward' }]
            : { new: { image: 'new.png' } }
        );
      },
    });
    vm.runInContext(source.replace(/^import[\s\S]*?;\s*/gm, '').replaceAll('export ', ''), context);
    context.showHomeDashboard();
    await new Promise((resolve) => setImmediate(resolve));
    const codesVisible = !nodes['[data-home-codes]'].hidden;
    const newRewardsVisible = !nodes['[data-home-new-rewards]'].hidden;
    assert.equal(codesVisible, scenario === 'active', scenario);
    assert.equal(newRewardsVisible, scenario !== 'active', scenario);
    assert.equal(nodes['[data-home-rewards-loading]'].hidden, true);
    assert.equal(requests.length, scenario === 'active' ? 0 : 2);
    assert.match(
      nodes[scenario === 'active' ? '[data-home-codes]' : '[data-home-rewards]'].innerHTML,
      scenario === 'active' ? /Available codes to redeem/ : /New reward/
    );
  }
});
