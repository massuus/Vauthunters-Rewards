import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderCodeCard,
  bindCodeRevealHandlers,
  bindCodeRedeemHandlers,
  loadCodeUnlockStatus,
  showLoginRedemptionResult,
} from '../public/js/components/special-pages/codes-page.js';

test('unlocked cards include legacy code mappings and refresh after claiming', async (t) => {
  const logout = {
    addEventListener(_type, callback) {
      this.click = callback;
    },
  };
  const account = { textContent: '', innerHTML: '', querySelector: () => logout };
  const cards = ['wand', 'day1', 'unclaimed'].map((id) => {
    const badge = { hidden: true };
    const button = { dataset: {}, disabled: false, getAttribute: () => null };
    return {
      dataset: { codeId: id },
      classList: { toggle() {}, remove() {} },
      badge,
      button,
      querySelector: (selector) => (selector === '[data-code-unlocked]' ? badge : button),
    };
  });
  const root = { querySelector: () => account, querySelectorAll: () => cards };
  const codes = [
    { id: 'wand' },
    { id: 'day1', rewardSetIds: ['green_christmas_hat'] },
    { id: 'unclaimed' },
  ];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.cache, 'no-store');
    return Response.json({
      playerName: 'TestPlayer',
      unlockedSets: ['wand', 'green_christmas_hat'],
    });
  });
  await loadCodeUnlockStatus(root, codes);
  assert.match(account.innerHTML, /href="\/\?TestPlayer">TestPlayer<\/a>/);
  assert.match(account.innerHTML, /Log out/);
  assert.equal(cards[0].button.textContent, 'Already unlocked');
  assert.deepEqual(
    cards.map((card) => card.badge.hidden),
    [false, false, true]
  );
  assert.deepEqual(
    cards.map((card) => card.button.disabled),
    [true, true, false]
  );
  assert.equal(cards[0].button.title, 'TestPlayer has already redeemed this reward.');
  assert.equal(cards[2].button.title, '');
  globalThis.fetch = async () =>
    Response.json({
      playerName: 'TestPlayer',
      unlockedSets: ['wand', 'green_christmas_hat', 'unclaimed'],
    });
  await loadCodeUnlockStatus(root, codes);
  assert.equal(cards[2].badge.hidden, false);
  assert.equal(cards[2].button.disabled, true);
  globalThis.fetch = async (url, init) => {
    if (url === '/api/auth/rewards/logout') {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['x-rewards-request'], '1');
      return Response.json({ message: 'Signed out.' });
    }
    return Response.json({}, { status: 401 });
  };
  await logout.click({ currentTarget: logout });
  assert.ok(cards.every((card) => card.badge.hidden && !card.button.disabled));
  assert.ok(cards.every((card) => card.button.textContent === 'Redeem here'));
  assert.match(account.innerHTML, /Sign in with Minecraft/);
});

test('reward cards omit missing videos and distinguish expired rewards', () => {
  const item = {
    name: 'Beard',
    code: 'iskall85-avpn',
    images: ['/img/iskall-beard.png'],
    expires: '24-12-2026',
  };
  const active = renderCodeCard(
    item,
    (value) => value,
    (value) => value
  );
  assert.match(active, /Available now/);
  assert.match(active, /Claim by 24-12-2026/);
  assert.doesNotMatch(active, /href="#"|Watch the reward stream/);
  assert.doesNotMatch(active, /data-copy-code|Copy &amp; redeem/);
  assert.match(active, /data-redeem-code="iskall85-avpn">Redeem here/);
  const expired = renderCodeCard(
    { ...item, vodUrl: 'https://www.twitch.tv/videos/123' },
    (value) => value,
    (value) => value,
    true
  );
  assert.match(expired, /Expired on 24-12-2026/);
  assert.match(expired, /Watch the reward stream/);
  assert.doesNotMatch(expired, /Available now/);
  assert.doesNotMatch(expired, /data-redeem-code|Redeem here/);
});

test('Redeem here posts only the code, prevents duplicate clicks without revealing code controls', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const status = { textContent: '' };
  const copy = { hidden: true };
  const readout = { hidden: true, textContent: '', removeAttribute() {} };
  const reveal = { setAttribute() {} };
  const elements = {
    '.codes-card__copy': copy,
    '[data-code-value]': readout,
    '.codes-card__reveal': reveal,
    '.codes-card__copy-status': status,
  };
  const card = { querySelector: (selector) => elements[selector] };
  const button = {
    disabled: false,
    closest: () => card,
    getAttribute: () => 'iskall85-avpn',
    setAttribute() {},
    removeAttribute() {},
    addEventListener(_type, callback) {
      this.click = callback;
    },
  };
  let resolve;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, '/api/rewards/redeem');
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers['x-rewards-request'], '1');
    assert.deepEqual(JSON.parse(init.body), { code: 'iskall85-avpn' });
    return new Promise((done) => {
      resolve = done;
    });
  };
  bindCodeRedeemHandlers({ querySelectorAll: () => [button] });
  const pending = button.click();
  await button.click();
  assert.equal(calls, 1);
  assert.equal(copy.hidden, true);
  assert.equal(readout.textContent, '');
  assert.equal(readout.hidden, true);
  assert.equal(button.disabled, true);
  resolve(
    new Response(JSON.stringify({ error: 'Redemption is temporarily unavailable.' }), {
      status: 503,
    })
  );
  await pending;
  assert.match(status.textContent, /temporarily unavailable/);
  assert.equal(button.disabled, false);
  globalThis.fetch = async () => {
    throw new Error('Offline');
  };
  await button.click();
  assert.match(status.textContent, /could not be confirmed/);
  globalThis.fetch = async () => new Response('{}');
  await button.click();
  assert.match(status.textContent, /successfully/);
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
  globalThis.fetch = async () => new Response('{}', { status: 401 });
  await button.click();
  assert.equal(destination, '/api/auth/rewards/login');
  assert.equal(copy.hidden, true);
});

test('manual reveal toggles the code without copy controls', () => {
  const status = { textContent: '' };
  const readout = {
    hidden: true,
    textContent: '',
    hasAttribute() {
      return this.hidden;
    },
    removeAttribute() {
      this.hidden = false;
    },
    setAttribute() {
      this.hidden = true;
    },
  };
  const card = {
    querySelector: (selector) => (selector === '[data-code-value]' ? readout : status),
  };
  const button = {
    getAttribute: () => 'iskall85-avpn',
    closest: () => card,
    setAttribute(name, value) {
      this[name] = value;
    },
    addEventListener(_type, callback) {
      this.click = callback;
    },
  };
  bindCodeRevealHandlers({ querySelectorAll: () => [button] });
  button.click();
  assert.equal(readout.hidden, false);
  assert.equal(readout.textContent, 'iskall85-avpn');
  assert.equal(button['aria-expanded'], 'true');
  button.click();
  assert.equal(readout.hidden, true);
  assert.equal(readout.textContent, '');
  assert.equal(button['aria-expanded'], 'false');
});

test('login-return feedback appears on the selected card without posting another redemption', async (t) => {
  for (const [cardSelector, statusSelector] of [
    ['.codes-card', '.codes-card__copy-status'],
    ['.home-code-reward', '[data-home-redeem-status]'],
  ]) {
    const status = { textContent: '' };
    const card = {
      querySelector: (selector) => {
        assert.equal(selector, statusSelector);
        return status;
      },
    };
    const button = {
      getAttribute: () => 'test-code',
      closest: (selector) => {
        assert.equal(selector, cardSelector);
        return card;
      },
    };
    const root = { querySelectorAll: () => [button] };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, '/api/rewards/result');
      assert.notEqual(init.method, 'POST');
      assert.equal(init.cache, 'no-store');
      return Response.json({
        code: 'test-code',
        message: 'TestPlayer redeemed this reward successfully.',
      });
    });
    await showLoginRedemptionResult(root, { cardSelector, statusSelector });
    assert.equal(status.textContent, 'TestPlayer redeemed this reward successfully.');
  }
});
