import { escapeHtml } from '../features/reward-utils.js';
import { copyAndRedeemCode } from '../utils/code-redemption.js';
import { proxiedImageUrl } from '../utils/dom-utils.js';
import { fetchCodesData, isCodeExpired } from './special-pages/codes-page.js';

let controller;
let refreshTimer;

export function renderHomeCodeReward(code) {
  const images = Array.isArray(code.images) ? code.images : [code.image];
  const artwork = images
    .filter(Boolean)
    .map(
      (image) =>
        `<img src="${escapeHtml(proxiedImageUrl(image))}" width="52" height="52" alt="${escapeHtml(code.name || 'Reward')}" loading="lazy">`
    )
    .join('');
  const streamUrl = code.vodUrl || code.streamUrl;
  const safeStream = /^https?:\/\//i.test(streamUrl || '') ? streamUrl : '';
  return `<article class="home-code-reward"><div class="home-reward"><div class="home-code-reward__images">${artwork}</div><span><strong>${escapeHtml(code.name || 'Reward code')}</strong>${code.expires ? `<small>Claimable until ${escapeHtml(code.expires)}</small>` : ''}</span></div><div class="home-code-reward__actions">${safeStream ? `<a class="home-button" href="${escapeHtml(safeStream)}" target="_blank" rel="noopener">Go to stream</a>` : ''}<button class="home-button" type="button" data-home-reveal-code="${escapeHtml(code.code)}" aria-expanded="false">Show code</button></div><code class="home-code-reward__code" data-home-code-value hidden aria-live="polite"></code><div class="home-code-reward__actions" data-home-code-actions hidden><button class="home-button" type="button" data-home-copy-code="${escapeHtml(code.code)}">Copy &amp; redeem</button><a class="home-button" href="https://companions.vaulthunters.gg/redeem" target="_blank" rel="noopener">Redeem code</a></div><p class="home-code-reward__status" data-home-copy-status role="status"></p></article>`;
}

export function hideHomeDashboard() {
  controller?.abort();
  clearInterval(refreshTimer);
  document.body?.classList.remove('is-home-dashboard');
  document.querySelectorAll('.home-sidebar').forEach((panel) => panel.remove());
}

export function showHomeDashboard() {
  hideHomeDashboard();
  const main = document.querySelector('main.main');
  if (!main) return;
  document.body.classList.add('is-home-dashboard');
  controller = new AbortController();
  const signal = controller.signal;
  const live = document.createElement('aside');
  live.className = 'home-sidebar home-sidebar--live';
  live.setAttribute('aria-label', 'Now live');
  live.innerHTML = `<header class="home-sidebar__header"><span class="home-eyebrow">On Twitch</span><h2>Now live<span class="home-live-dot" aria-hidden="true"></span></h2></header><section><h3>Vault Crafters</h3><div data-home-official><p class="home-empty">Checking live streams...</p></div></section><section><h3>Community</h3><div data-home-community><p class="home-empty">Checking live streams...</p></div></section><p class="home-sidebar__foot">Want to appear here? Add <strong>vh3</strong> to your Twitch stream tags.</p><a class="home-text-link" href="?live">All live streams &rarr;</a>`;
  const rewards = document.createElement('aside');
  rewards.className = 'home-sidebar home-sidebar--rewards';
  rewards.setAttribute('aria-label', 'Rewards');
  rewards.innerHTML = `<section data-home-codes hidden></section><header class="home-sidebar__header"><span class="home-eyebrow">The latest additions</span><h2>New rewards</h2></header><div data-home-rewards><p class="home-empty">Loading rewards...</p></div><a class="home-button" href="?all">Explore all rewards</a>`;
  main.append(live, rewards);
  const loadLive = async (url, target, official) => {
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (signal.aborted) return;
      if (data.stale) throw new Error();
      const streamers = (data.streamers || []).filter((row) => !official || row.live);
      target.innerHTML =
        streamers
          .map(
            (row) =>
              `<a class="home-stream" href="https://www.twitch.tv/${encodeURIComponent(row.login)}" target="_blank" rel="noopener">${row.profileImageUrl ? `<img src="${escapeHtml(proxiedImageUrl(row.profileImageUrl))}" width="36" height="36" alt="" loading="lazy">` : '<span class="home-stream__placeholder" aria-hidden="true">&#9679;</span>'}<span><strong>${escapeHtml(row.displayName || row.login)}</strong><small>${escapeHtml(official ? (row.inVault ? 'Running a vault' : 'Live on Twitch') : row.title || 'Vault Hunters')}</small>${official ? '' : `<span class="home-stream__meta"><span>${Number(row.viewerCount || 0).toLocaleString()} viewer${Number(row.viewerCount || 0) === 1 ? '' : 's'}</span>${row.language ? `<span>${escapeHtml(String(row.language).toUpperCase())}</span>` : ''}</span>`}</span></a>`
          )
          .join('') || '<p class="home-empty">No streams live right now.</p>';
    } catch {
      if (!signal.aborted)
        target.innerHTML = '<p class="home-empty">Live status is unavailable.</p>';
    }
  };
  const refresh = () => {
    if (document.hidden || signal.aborted) return;
    void loadLive('/api/live-status', live.querySelector('[data-home-official]'), true);
    void loadLive('/api/community-live', live.querySelector('[data-home-community]'), false);
  };
  refresh();
  refreshTimer = setInterval(refresh, 60000);
  void Promise.all([
    fetch('/api/sets?source=rewards', { signal }).then((response) => {
      if (!response.ok) throw new Error('Rewards API unavailable');
      return response.json();
    }),
    fetch('/data/set-art.json', { signal }).then((response) => {
      if (!response.ok) throw new Error('Catalog unavailable');
      return response.json();
    }),
  ])
    .then(([apiRewards, artwork]) => {
      if (signal.aborted) return;
      const apiById = new Map(
        (Array.isArray(apiRewards) ? apiRewards : [])
          .filter((reward) => reward && typeof reward.id === 'string')
          .map((reward) => [reward.id, reward])
      );
      const entries = Object.entries(artwork)
        .filter(([id, local]) => apiById.has(id) && !local.profileOnly)
        .map(([id, local]) => ({ ...apiById.get(id), local }))
        .reverse()
        .slice(0, 5);
      rewards.querySelector('[data-home-rewards]').innerHTML =
        entries
          .map((reward) => {
            const local = reward.local;
            return `<a class="home-reward" href="?all"><img src="${escapeHtml(proxiedImageUrl(local.image || '/img/unknown_item.png'))}" width="52" height="52" alt="" loading="lazy"><span><strong>${escapeHtml(reward.displayName || local.label || reward.id)}</strong><small>${escapeHtml(reward.category || local.category || 'Reward')}</small></span></a>`;
          })
          .join('') ||
        '<p class="home-empty">Explore the reward collection for all available rewards.</p>';
    })
    .catch(() => {
      if (!signal.aborted)
        rewards.querySelector('[data-home-rewards]').innerHTML =
          '<p class="home-empty">Rewards are unavailable right now.</p>';
    });
  void fetchCodesData()
    .then((codes) => {
      if (signal.aborted) return;
      const active = codes.filter((code) => code.code && !isCodeExpired(code.expires));
      if (!active.length) return;
      const section = rewards.querySelector('[data-home-codes]');
      section.hidden = false;
      section.innerHTML = `<header class="home-sidebar__header"><h2>Available codes to redeem</h2></header>${active.map(renderHomeCodeReward).join('')}<a class="home-text-link" href="?codes">View all codes &rarr;</a>`;
      bindHomeCodeHandlers(section, signal);
    })
    .catch(() => {});
}

export function bindHomeCodeHandlers(section, signal) {
  section.querySelectorAll('[data-home-reveal-code]').forEach((button) => {
    button.addEventListener(
      'click',
      () => {
        const card = button.closest('.home-code-reward');
        const readout = card.querySelector('[data-home-code-value]');
        const show = readout.hidden;
        readout.textContent = show ? button.getAttribute('data-home-reveal-code') : '';
        readout.hidden = !show;
        card.querySelector('[data-home-code-actions]').hidden = !show;
        card.querySelector('[data-home-copy-status]').textContent = '';
        button.textContent = show ? 'Hide code' : 'Show code';
        button.setAttribute('aria-expanded', String(show));
      },
      { signal }
    );
  });
  section.querySelectorAll('[data-home-copy-code]').forEach((button) => {
    button.addEventListener(
      'click',
      async () => {
        const card = button.closest('.home-code-reward');
        const status = card.querySelector('[data-home-copy-status]');
        try {
          const message = await copyAndRedeemCode(button.getAttribute('data-home-copy-code'));
          if (!signal?.aborted && !card.querySelector('[data-home-code-value]').hidden)
            status.textContent = message;
        } catch {
          if (!signal?.aborted && !card.querySelector('[data-home-code-value]').hidden)
            status.textContent = 'Copy unavailable. Select and copy the code above.';
        }
      },
      { signal }
    );
  });
}
