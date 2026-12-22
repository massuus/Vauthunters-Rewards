const CODES_QUERY_KEYWORDS = ['codes', 'code'];
const CODES_DATA_URL = '/data/codes.json';
const UNKNOWN_ITEM_IMAGE = '/img/unknown_item.png';

let codesDataPromise = null;
const unlockStatusVersions = new WeakMap();

export function isCodeExpired(expiryDateString) {
  if (!expiryDateString) return false;

  try {
    // Parse date in DD-MM-YYYY format
    const [day, month, year] = expiryDateString.split('-').map(Number);
    if (!day || !month || !year) return false;

    const expiryDate = new Date(year, month - 1, day);
    // Set to end of day for comparison
    expiryDate.setHours(23, 59, 59, 999);

    return new Date() > expiryDate;
  } catch {
    return false;
  }
}

export function isCodesQuery(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  return CODES_QUERY_KEYWORDS.includes(normalized);
}

export async function fetchCodesData() {
  if (!codesDataPromise) {
    codesDataPromise = fetch(CODES_DATA_URL)
      .then((response) => {
        if (!response.ok) {
          throw new Error('Failed to load codes');
        }
        return response.json();
      })
      .then((data) => (Array.isArray(data) ? data : []))
      .catch((error) => {
        codesDataPromise = null;
        throw error;
      });
  }

  return codesDataPromise;
}

export function renderCodeCard(item, proxiedImageUrl, escapeHtml, isExpired = false) {
  const safeName = escapeHtml(item?.name || 'Mystery Reward');
  const safeDescription = escapeHtml(
    item?.description || 'Watch the VOD to learn how to unlock this code.'
  );

  // Support both old 'image' field and new 'images' array
  let imageSources = [];
  if (Array.isArray(item?.images) && item.images.length) {
    imageSources = item.images;
  } else if (item?.image) {
    imageSources = [item.image];
  } else {
    imageSources = [UNKNOWN_ITEM_IMAGE];
  }

  // Generate image HTML for all images
  const imagesHtml = imageSources
    .map((imageSource) => {
      const safeImage = escapeHtml(proxiedImageUrl(imageSource));
      const fallbackClass = imageSource === UNKNOWN_ITEM_IMAGE ? ' class="pixelated-image"' : '';
      return `<img${fallbackClass} src="${safeImage}" alt="${safeName} reward icon" loading="lazy" decoding="async" width="72" height="72">`;
    })
    .join('');

  const safeVodUrl = item?.vodUrl ? escapeHtml(item.vodUrl) : '';
  const expiryLabel = isExpired ? 'Expired on' : 'Claim by';
  const safeCode = escapeHtml(item?.code || '???');
  const safeExpiry = escapeHtml(item?.expires || '');
  const expiredClass = isExpired ? ' codes-card--expired' : '';

  return `
    <article class="codes-card${expiredClass}" data-code-id="${escapeHtml(item?.id || '')}">
      <div class="codes-card__art">${imagesHtml}</div>
      <div class="codes-card__body">
        <div class="codes-card__meta">
          <span class="codes-card__status${isExpired ? ' codes-card__status--expired' : ''}">${isExpired ? 'Expired' : 'Available now'}</span>
          <span class="codes-card__unlocked" data-code-unlocked hidden>&#10003; Already unlocked</span>
          ${safeExpiry ? `<span class="codes-card__expiry">${expiryLabel} ${safeExpiry}</span>` : ''}
        </div>
        <h3>${safeName}</h3>
        <p class="codes-card__description">${safeDescription}</p>
        ${safeVodUrl ? `<a class="codes-card__vod" href="${safeVodUrl}" target="_blank" rel="noopener">Watch the reward stream <span aria-hidden="true">&#8599;</span></a>` : ''}
        <div class="codes-card__reveal-row">
          <button class="codes-card__reveal" type="button" data-code="${safeCode}" aria-expanded="false">Reveal code</button>
          ${!isExpired ? `<span class="codes-card__redeem-wrap" data-redeem-tooltip><button class="codes-card__redeem" type="button" data-redeem-code="${safeCode}">Redeem here</button></span>` : ''}
        </div>
        <code class="codes-card__code" data-code-value hidden aria-live="polite"></code>
        <span class="codes-card__copy-status" role="status"></span>
      </div>
    </article>
  `;
}

export async function loadCodeUnlockStatus(resultContainer, codes, { signal } = {}) {
  const account = resultContainer.querySelector('[data-codes-account]');
  if (!account || signal?.aborted) return;
  const version = (unlockStatusVersions.get(resultContainer) || 0) + 1;
  unlockStatusVersions.set(resultContainer, version);
  const isCurrent = () => !signal?.aborted && unlockStatusVersions.get(resultContainer) === version;
  try {
    const response = await fetch('/api/rewards/status', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
    if (!isCurrent()) return;
    if (response.status === 401) {
      resultContainer.querySelectorAll('[data-code-id]').forEach((card) => {
        card.classList.remove('codes-card--unlocked');
        card.querySelector('[data-code-unlocked]').hidden = true;
        const button = card.querySelector('[data-redeem-code]');
        if (button) {
          button.dataset.rewardUnlocked = 'false';
          button.disabled = button.getAttribute('aria-busy') === 'true';
          button.textContent = 'Redeem here';
          button.title = '';
        }
        const tooltip = card.querySelector('[data-redeem-tooltip]');
        if (tooltip) tooltip.title = '';
      });
      account.innerHTML =
        '<a href="/api/auth/rewards/login">Sign in with Minecraft</a> to see unlocked rewards.';
      return;
    }
    const result = await response.json();
    if (!isCurrent()) return;
    if (!response.ok || !Array.isArray(result.unlockedSets))
      throw new Error('Unlock status unavailable');
    const name = /^[a-z0-9_]{1,16}$/i.test(result.playerName || '') ? result.playerName : null;
    account.innerHTML = `Signed in as ${name ? `<a href="/?${encodeURIComponent(name)}">${name}</a>` : 'your Minecraft account'}. <button type="button" class="codes-page__logout" data-codes-logout>Log out</button> <span data-logout-status role="status"></span>`;
    account.querySelector('[data-codes-logout]').addEventListener(
      'click',
      async (event) => {
        const button = event.currentTarget;
        if (button.disabled || signal?.aborted) return;
        button.disabled = true;
        unlockStatusVersions.set(resultContainer, version + 1);
        try {
          const response = await fetch('/api/auth/rewards/logout', {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            signal,
            headers: { 'x-rewards-request': '1' },
          });
          if (!response.ok) throw new Error('Logout failed');
          if (!signal?.aborted) await loadCodeUnlockStatus(resultContainer, codes, { signal });
        } catch {
          if (!signal?.aborted) {
            account.querySelector('[data-logout-status]').textContent =
              'Could not log out. Please try again.';
            button.disabled = false;
          }
        }
      },
      { signal }
    );
    const unlockedSets = new Set(result.unlockedSets);
    const codeById = new Map(codes.map((code) => [code.id, code]));
    resultContainer.querySelectorAll('[data-code-id]').forEach((card) => {
      const code = codeById.get(card.dataset.codeId);
      if (!code) return;
      const setIds = code.rewardSetIds || [code.id];
      const unlocked = setIds.length > 0 && setIds.every((id) => unlockedSets.has(id));
      card.classList.toggle('codes-card--unlocked', unlocked);
      card.querySelector('[data-code-unlocked]').hidden = !unlocked;
      const button = card.querySelector('[data-redeem-code]');
      if (button) {
        button.textContent = unlocked ? 'Already unlocked' : 'Redeem here';
        button.dataset.rewardUnlocked = String(unlocked);
        button.disabled = unlocked || button.getAttribute('aria-busy') === 'true';
        button.title = unlocked ? `${result.playerName} has already redeemed this reward.` : '';
        const tooltip = card.querySelector('[data-redeem-tooltip]');
        if (tooltip) tooltip.title = button.title;
      }
    });
  } catch {
    if (isCurrent())
      account.textContent = 'Unlocked reward status is unavailable. You can still redeem codes.';
  }
}

export function bindCodeRevealHandlers(resultContainer) {
  resultContainer.querySelectorAll('.codes-card__reveal').forEach((button) => {
    button.addEventListener('click', () => {
      const codeValue = button.getAttribute('data-code') || '';
      const parentCard = button.closest('.codes-card');
      if (!parentCard) return;
      const readout = parentCard.querySelector('[data-code-value]');
      if (!readout) return;
      const isHidden = readout.hasAttribute('hidden');
      button.setAttribute('aria-expanded', String(isHidden));
      parentCard.querySelector('.codes-card__copy-status').textContent = '';

      if (isHidden) {
        readout.textContent = codeValue;
        readout.removeAttribute('hidden');
        button.textContent = 'Hide code';
      } else {
        readout.textContent = '';
        readout.setAttribute('hidden', '');
        button.textContent = 'Reveal code';
      }
    });
  });
}

export async function showLoginRedemptionResult(
  resultContainer,
  { signal, cardSelector = '.codes-card', statusSelector = '.codes-card__copy-status' } = {}
) {
  if (signal?.aborted) return;
  try {
    const response = await fetch('/api/rewards/result', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
    if (!response.ok || response.status === 204 || signal?.aborted) return;
    const result = await response.json();
    if (signal?.aborted) return;
    const message = result.error || result.message;
    if (typeof message !== 'string') return;
    const button = [...resultContainer.querySelectorAll('[data-redeem-code]')].find(
      (button) => button.getAttribute('data-redeem-code') === result.code
    );
    const card = button?.closest(cardSelector);
    const status = card?.querySelector(statusSelector);
    if (status) {
      status.textContent = message;
      card.scrollIntoView?.({ block: 'center' });
    } else {
      const notice = document.createElement('p');
      notice.setAttribute('role', 'status');
      notice.textContent = message;
      resultContainer.prepend(notice);
    }
  } catch {
    // The callback already made its one attempt. A failed result lookup must
    // never retry the redemption or send the user through another login.
  }
}

export function bindCodeRedeemHandlers(
  resultContainer,
  {
    signal,
    cardSelector = '.codes-card',
    statusSelector = '.codes-card__copy-status',
    returnTo,
    onResult,
  } = {}
) {
  resultContainer.querySelectorAll('[data-redeem-code]').forEach((button) => {
    button.addEventListener(
      'click',
      async () => {
        if (button.disabled || signal?.aborted) return;
        const card = button.closest(cardSelector);
        const status = card.querySelector(statusSelector);
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        status.textContent = 'Checking redemption…';
        try {
          const response = await fetch('/api/rewards/redeem', {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            signal,
            headers: { 'content-type': 'application/json', 'x-rewards-request': '1' },
            body: JSON.stringify({ code: button.getAttribute('data-redeem-code') }),
          });
          if (signal?.aborted) return;
          if (response.status === 401) {
            // The server carries this explicit redemption through sign-in.
            const loginUrl =
              returnTo === '/' ? '/api/auth/rewards/login?returnTo=%2F' : '/api/auth/rewards/login';
            window.location.assign(loginUrl);
            return;
          }
          const result = await response.json();
          if (signal?.aborted) return;
          status.textContent = response.ok
            ? result.message || 'Code redeemed successfully.'
            : result.error || 'Redemption is unavailable. Please try again.';
          onResult?.();
        } catch {
          if (signal?.aborted) return;
          status.textContent = 'Redemption could not be confirmed. Please try again.';
        } finally {
          button.disabled = button.dataset?.rewardUnlocked === 'true';
          button.removeAttribute('aria-busy');
        }
      },
      { signal }
    );
  });
}

export function bindExpiredCodesToggle(resultContainer) {
  const toggleButton = resultContainer.querySelector('.codes-expired-toggle');
  if (!toggleButton) return;

  toggleButton.addEventListener('click', () => {
    const container = document.getElementById(toggleButton.getAttribute('aria-controls'));
    if (!container) return;

    const isExpanded = toggleButton.getAttribute('aria-expanded') === 'true';
    toggleButton.setAttribute('aria-expanded', !isExpanded);

    if (isExpanded) {
      container.setAttribute('hidden', '');
    } else {
      container.removeAttribute('hidden');
    }
  });
}

export async function renderCodesPage(
  resultContainer,
  setFavicon,
  setMetaDescription,
  updateQueryString,
  proxiedImageUrl,
  escapeHtml,
  DEFAULT_FAVICON,
  { signal } = {}
) {
  if (signal?.aborted) return;
  resultContainer.classList.remove('hidden');
  resultContainer.innerHTML = `
    <section class="codes-page">
      <div class="codes-page__loading">Loading codes...</div>
    </section>
  `;
  setFavicon(DEFAULT_FAVICON);
  document.title = 'Vault Hunters Reward Codes';
  setMetaDescription(
    'Here is a comprehensive list on how to unlock all possible Vault Hunters code rewards.'
  );

  try {
    const codes = await fetchCodesData();
    if (signal?.aborted) return;

    // Separate active and expired codes
    const activeCodes = [];
    const expiredCodes = [];
    codes.forEach((item) => {
      if (isCodeExpired(item?.expires)) {
        expiredCodes.push(item);
      } else {
        activeCodes.push(item);
      }
    });

    // Render active codes
    const activeCards = activeCodes.length
      ? activeCodes.map((item) => renderCodeCard(item, proxiedImageUrl, escapeHtml, false)).join('')
      : '';

    // Render expired codes
    const expiredCards = expiredCodes.length
      ? expiredCodes.map((item) => renderCodeCard(item, proxiedImageUrl, escapeHtml, true)).join('')
      : '';

    // Build expired section with collapsible toggle
    const expiredSection = expiredCodes.length
      ? `
      <div class="codes-expired-section">
        <button class="codes-expired-toggle" aria-expanded="false" aria-controls="expired-codes-container">
          <span class="codes-expired-toggle__icon" aria-hidden="true">&#8250;</span>
          <span class="codes-expired-toggle__text">Past rewards <span class="codes-page__count">${expiredCodes.length}</span></span>
        </button>
        <div id="expired-codes-container" class="codes-grid codes-grid--expired" hidden>
          ${expiredCards}
        </div>
      </div>
    `
      : '';

    const mainContent =
      activeCodes.length || expiredCodes.length
        ? `
        ${activeCards ? `<section class="codes-page__active" aria-labelledby="active-codes-title"><div class="codes-page__section-heading"><h3 id="active-codes-title">Ready to unlock</h3><span class="codes-page__count">${activeCodes.length} available</span></div><div class="codes-grid">${activeCards}</div></section>` : '<p class="codes-page__empty">No active codes right now. Check back for the next reward drop.</p>'}
        ${expiredSection}
      `
        : '<p class="codes-page__empty">No featured codes yet. Check back soon!</p>';

    resultContainer.innerHTML = `
      <section class="codes-page" aria-live="polite">
        <header class="codes-page__intro">
          <h2 class="codes-page__title">Reward codes</h2>
          <a class="codes-page__redeem-btn" href="https://companions.vaulthunters.gg/redeem" target="_blank" rel="noopener">Redeem a code <span aria-hidden="true">&#8599;</span></a>
        </header>
        <p class="codes-page__account" data-codes-account role="status">Checking unlocked rewards…</p>
        ${mainContent}
        <p class="codes-page__footnote">Sign in with Minecraft to redeem here. Expired codes are kept here as a reward archive.</p>
      </section>
    `;

    bindCodeRevealHandlers(resultContainer);
    const refreshUnlocks = () => {
      void loadCodeUnlockStatus(resultContainer, codes, { signal });
    };
    bindCodeRedeemHandlers(resultContainer, { signal, onResult: refreshUnlocks });
    bindExpiredCodesToggle(resultContainer);
    refreshUnlocks();
    void showLoginRedemptionResult(resultContainer, { signal });
    updateQueryString(CODES_QUERY_KEYWORDS[0]);
  } catch (error) {
    if (signal?.aborted) return;
    resultContainer.innerHTML = `
      <section class="codes-page">
        <p class="codes-page__error">We couldn't load the reward codes right now. Please refresh and try again.</p>
      </section>
    `;
    updateQueryString('');
    throw error;
  }
}
