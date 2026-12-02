// An enduring place of honour, independent of scores or leaderboard availability.
import { LEGENDS } from '../data/legends.js';

export function renderLegendsMemorial(proxiedImageUrl) {
  return `<section class="legends-memorial" aria-label="#NeverEverLeaving memorial">
    <header class="legends-memorial__heading">
      <h2>#NeverEverLeaving</h2>
      <p class="legends-memorial__dedication">These legends will be forever in our hearts.</p>
    </header>
    <div class="legends-memorial__players">${LEGENDS.map((name) => {
      const avatar = proxiedImageUrl(`https://mc-heads.net/avatar/${name}/64`);
      return `<a class="legends-memorial__player" href="?username=${name}" aria-label="Open ${name}'s rewards">
        <img class="legends-memorial__heart" src="/img/heart.webp" alt="" width="16" height="16" aria-hidden="true">
        <img class="legends-memorial__portrait" src="${avatar}" alt="" width="28" height="28" loading="lazy">
        <strong>${name}</strong>
        <span class="legends-memorial__unlock" aria-label="All sets unlocked" title="All sets unlocked">All sets</span>
      </a>`;
    }).join('')}</div>
  </section>`;
}
