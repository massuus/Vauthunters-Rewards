import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { copyAndRedeemCode } from '../public/js/utils/code-redemption.js';

test('home code actions appear on reveal, copy with feedback, and disappear on hide', async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let opened;
  const tab = {
    location: {
      replace: (url) => {
        opened = url;
      },
    },
    close() {},
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { open: () => tab } });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  });
  let copied;
  const context = vm.createContext({
    copyAndRedeemCode,
    escapeHtml: (value) => value,
    proxiedImageUrl: (value) => value,
    navigator: {
      clipboard: {
        async writeText(value) {
          copied = value;
        },
      },
    },
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: context.navigator });
  const source = await readFile(
    new URL('../public/js/components/home-dashboard.js', import.meta.url),
    'utf8'
  );
  vm.runInContext(source.replace(/^import[\s\S]*?;\s*/gm, '').replaceAll('export ', ''), context);
  const html = context.renderHomeCodeReward({ code: 'test-code', name: 'Test' });
  assert.match(html, /data-home-code-actions hidden/);
  assert.match(html, /https:\/\/companions\.vaulthunters\.gg\/redeem/);
  const readout = { hidden: true, textContent: '' };
  const actions = { hidden: true };
  const status = { textContent: '' };
  const elements = {
    '[data-home-code-value]': readout,
    '[data-home-code-actions]': actions,
    '[data-home-copy-status]': status,
  };
  const card = { querySelector: (selector) => elements[selector] };
  const makeButton = () => ({
    closest: () => card,
    getAttribute: () => 'test-code',
    setAttribute(name, value) {
      this[name] = value;
    },
    addEventListener(_type, callback) {
      this.click = callback;
    },
  });
  const reveal = makeButton();
  const copy = makeButton();
  context.bindHomeCodeHandlers({
    querySelectorAll: (selector) => [selector === '[data-home-reveal-code]' ? reveal : copy],
  });
  reveal.click();
  assert.equal(actions.hidden, false);
  assert.equal(readout.textContent, 'test-code');
  await copy.click();
  assert.equal(copied, 'test-code');
  assert.match(status.textContent, /Code copied/);
  assert.equal(opened, 'https://companions.vaulthunters.gg/redeem');
  context.navigator.clipboard.writeText = async () => {
    throw new Error('Denied');
  };
  await copy.click();
  assert.match(status.textContent, /Select and copy/);
  reveal.click();
  assert.equal(actions.hidden, true);
  assert.equal(readout.hidden, true);
  assert.equal(status.textContent, '');
  assert.equal(reveal['aria-expanded'], 'false');
});
