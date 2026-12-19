import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderCodeCard,
  bindCodeRevealHandlers,
  bindCodeCopyHandlers,
} from '../public/js/components/special-pages/codes-page.js';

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
  assert.match(active, /data-copy-code="iskall85-avpn" hidden/);
  const expired = renderCodeCard(
    { ...item, vodUrl: 'https://www.twitch.tv/videos/123' },
    (value) => value,
    (value) => value,
    true
  );
  assert.match(expired, /Expired on 24-12-2026/);
  assert.match(expired, /Watch the reward stream/);
  assert.doesNotMatch(expired, /Available now/);
});

test('reveal, hide, and copy controls keep their state and report clipboard failure', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let opened;
  let closed = false;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      open: () => ({
        location: {
          replace: (url) => {
            opened = url;
          },
        },
        close: () => {
          closed = true;
        },
      }),
    },
  });
  let copied;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        async writeText(value) {
          copied = value;
        },
      },
    },
  });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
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
  const buttons = ['reveal', 'copy'].map(() => ({
    hidden: true,
    getAttribute: () => 'iskall85-avpn',
    setAttribute(name, value) {
      this[name] = value;
    },
    addEventListener(_type, callback) {
      this.click = callback;
    },
    closest: () => card,
  }));
  const card = {
    querySelector(selector) {
      if (selector === '[data-code-value]') return readout;
      return selector === '.codes-card__copy' ? buttons[1] : status;
    },
  };
  const root = {
    querySelectorAll: (selector) => [buttons[selector === '.codes-card__reveal' ? 0 : 1]],
  };
  bindCodeRevealHandlers(root);
  bindCodeCopyHandlers(root);
  buttons[0].click();
  assert.equal(readout.textContent, 'iskall85-avpn');
  assert.equal(buttons[1].hidden, false);
  assert.equal(buttons[0]['aria-expanded'], 'true');
  await buttons[1].click();
  assert.equal(copied, 'iskall85-avpn');
  assert.match(status.textContent, /Code copied/);
  assert.equal(opened, 'https://companions.vaulthunters.gg/redeem');
  navigator.clipboard.writeText = async () => {
    throw new Error('Denied');
  };
  await buttons[1].click();
  assert.match(status.textContent, /Select and copy/);
  assert.equal(closed, true);
  buttons[0].click();
  assert.equal(readout.hidden, true);
  assert.equal(buttons[1].hidden, true);
  assert.equal(status.textContent, '');
});
