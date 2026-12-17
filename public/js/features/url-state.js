// URL query string and state management

import { syncActiveNavigation } from '../components/navigation.js';

/**
 * Get the username or query from the query string
 */
export function getUsernameFromQuery() {
  if (/^\/admin\/?$/i.test(window.location.pathname)) return 'admin';
  const { search } = window.location;

  if (!search || search.length <= 1) {
    return '';
  }

  const rawQuery = search.slice(1);
  if (!rawQuery) {
    return '';
  }

  const decode = (value) => {
    try {
      return decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      return value;
    }
  };

  // Try standard parameters first
  const params = new URLSearchParams(rawQuery);
  const twitchUsername = params.get('twitchUsername');
  if (twitchUsername) return `twitch:${twitchUsername.trim()}`;
  const leaderboardTarget = params.get('leaderboard');
  if (params.has('leaderboard')) {
    const target = decode(leaderboardTarget || '').trim();
    return target ? `leaderboard:${target}` : 'leaderboard';
  }

  const serverTarget = params.get('server');
  if (serverTarget) {
    return `server:${decode(serverTarget).trim()}`;
  }

  const candidate = params.get('username') || params.get('user') || params.get('name');

  if (candidate) {
    return decode(candidate).trim();
  }

  // Try the first segment (for ?all, ?codes, or ?username format)
  const firstSegment = rawQuery.split('&')[0] || '';

  if (!firstSegment) {
    return '';
  }

  if (firstSegment.includes('=')) {
    const [, value = ''] = firstSegment.split('=');
    return decode(value).trim();
  }

  // Return the raw segment (handles ?all, ?codes, etc.)
  return decode(firstSegment).trim();
}

/**
 * Get the share URL for the current profile
 */
export function getShareUrl(username) {
  const path = window.location.pathname === '/' ? '' : window.location.pathname;
  return `${window.location.origin}${path}?${encodeURIComponent(username)}`;
}

// A restored view may normalize its URL while rendering. Keep the visited URL
// intact, including leaderboard and stats filters, until a new navigation starts.
let restoringHistory = false;
let navigationId = 0;

export function beginNavigation({ restore = false } = {}) {
  restoringHistory = restore;
  return ++navigationId;
}

export function finishNavigation(id) {
  if (id === navigationId) restoringHistory = false;
}

/** Write a raw query, creating one entry per distinct destination. */
export function writeQueryString(query, { replace = false } = {}) {
  if (!restoringHistory) {
    const destination = `${window.location.pathname}${query ? `?${query}` : ''}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash || ''}`;
    if (destination !== current) {
      window.history[replace ? 'replaceState' : 'pushState']({}, '', destination);
    }
  }
  syncActiveNavigation();
}

/** Update the query string with a username or a simple route. */
export function updateQueryString(username) {
  writeQueryString(username ? encodeURIComponent(username) : '');
}
