// The Places tab of the chapter sheet: where the listener was before a jump,
// when the sleep timer stopped, or at the end of an earlier session.
// Storage and its rules live in ../places.mjs.
import { escapeHTML, formatTime, relativeTime } from '../util/format.js';

const REASON_LABELS = {
  jump: 'Before a jump',
  sleep: 'Sleep timer stopped',
  stopped: 'Last session ended'
};

let deps = null;
// What the rows show. A jump still finishing may re-record a place meanwhile.
let shown = [];

// deps: {
//   getPlaces,            // () => places of the open book, newest first
//   getChapterTitle,      // (chapterIndex) => display title
//   goToPlace,            // (place) => Promise, jumps and saves
//   dismissChapterSheet   // () => close the sheet
// }
export function initPlaces(options) {
  deps = options;
  document.getElementById('chapter-sheet-places')?.addEventListener('click', event => {
    const row = event.target.closest('[data-place]');
    const place = row && shown[Number(row.dataset.place)];
    if (!place) return;
    deps.dismissChapterSheet();
    Promise.resolve(deps.goToPlace(place)).catch(error => console.error('Could not go to that place:', error));
  });
}

export function renderPlacesSection() {
  const container = document.getElementById('chapter-sheet-places');
  if (!container || !deps) return;
  shown = deps.getPlaces();
  container.innerHTML = shown.length
    ? shown.map((place, index) => `
      <button type="button" class="bookmark-row place-row" data-place="${index}">
        <span class="bookmark-row-main">
          <span class="bookmark-row-title">${escapeHTML(deps.getChapterTitle(place.chapterIndex))} &middot; ${formatTime(place.seconds)}</span>
          <span class="bookmark-row-meta">${escapeHTML(`${REASON_LABELS[place.reason]} · ${relativeTime(new Date(place.at).toISOString())}`)}</span>
        </span>
      </button>`).join('')
    : '<p class="places-empty">When you jump, or the sleep timer stops, the spot you left is kept here.</p>';
}
