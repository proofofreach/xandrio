import { API_BASE, apiGet, apiSend, getCurrentUser, syncHeaders } from '../api.js';
import { formatApiDetails, escapeHTML, safeAttr, encodeState, decodeState } from '../util/format.js';
import { activeImport, beginImport, latestImport, streamImportJob } from '../features/import-activity.js';
import { onActivate } from '../ui/keys.js';
import { trapFocus } from '../ui/focus-trap.js';
import { getDefaultSearchSources } from '../client-settings.js';
import { findOtherEdition, normalizeLibraryQuery } from '../util/library-search.mjs';

let deps = {};
let searchInput = null;
let searchBtn = null;
let searchResults = null;
let downloadError = null;
let languageFilter = null;
let uploadBtn = null;
let dropZone = null;
let fileInput = null;
let sourceControls = null;
let sourceReset = null;
let sourceMessage = null;
let searchClearBtn = null;
let filterToggle = null;
let filterPanel = null;
let filterScrim = null;
let filterCloseBtn = null;
let filterApplyBtn = null;
let releaseFilterFocus = null;
let filterCount = null;
let resultsCount = null;
let searchSort = null;
let searchSortWrap = null;
let lastSearchWorks = [];
let lastSearchIntent = null;
let lastSearchCorrection = null;
let workById = new Map();
let editionAlternativesByHash = new Map();
let visibleWorkCount = 0;
let searchLoadObserver = null;
let searchLoadMore = null;
let dragDepth = 0;
let sourceAvailability = new Map();
let selectedSources = new Set();
let latestSourceStatus = {};
let sourceSelectionMessage = '';
let searchInProgress = false;
let searchRequestVersion = 0;
let latestImportRequest = 0;
const PROGRESS_TIMEOUT_MS = 15000;
let activeSearchRequest = null;
let searchSourcesReady = false;
const SEARCH_COVER_RETRY_DELAY_MS = 3000;
const MOBILE_SEARCH_MEDIA = '(max-width: 759px)';
// A query handed over by the library's "Search online for …", until this view
// is on screen; then, until the sources have loaded.
let handedOverQuery = '';
let queryAwaitingSources = '';
let searchFormat = 'all';
let recordingsEnabled = false;
let estimatesEnabled = false;
const DEFAULT_MINIMUM_SEEDERS = 3;
let minimumFilter = null;
let appliedLocally = false;
let recordingItems = [];
let recordingResults = null;
let noEbookMatches = false;
const pairedWorks = new Set();
// The rest of a progressive response never arrived.
let searchCutShort = false;
const SEARCH_URL_PARAMS = ['q', 'language', 'sources', 'sort', 'format'];

const SOURCE_GROUPS = [
  { id: 'open', label: 'Public domain' },
  { id: 'libraries', label: 'Libraries' },
  { id: 'catalogs', label: 'Your catalogs' }
];

// Fallback grouping when /api/search/sources has not loaded; otherwise the
// server-reported rightsStatus decides the group.
const RIGHTS_STATUS_GROUPS = {
  'provider-metadata': 'open',
  unverified: 'libraries',
  'operator-configured': 'catalogs'
};

// One name per source on every Add books surface: chips, the filter summary,
// result rows and source messages.
const SEARCH_SOURCES = [
  { id: 'standardebooks', label: 'Standard Ebooks', group: 'open' },
  { id: 'gutenberg', label: 'Project Gutenberg', group: 'open' },
  { id: 'zlibrary', label: 'Z-Library', group: 'libraries' },
  { id: 'internetarchive', label: 'Internet Archive', group: 'libraries' },
  { id: 'oceanofpdf', label: 'Ocean of PDF', group: 'libraries', site: 'https://oceanofpdf.com/', queryKey: 's' },
  { id: 'welib', label: 'WeLib', group: 'libraries', site: 'https://welib.gl/search', queryKey: 'q' },
  { id: 'manyarchives', label: 'Many Archives', group: 'libraries', site: 'https://manyarchives.org/?view=books', queryKey: 'q' },
  { id: 'opds', label: 'My catalog', group: 'catalogs' }
];

function sourceGroupId(source) {
  const rights = sourceAvailability.get(source.id)?.rightsStatus;
  return RIGHTS_STATUS_GROUPS[rights] || source.group;
}

// The operator can name their OPDS catalog via OPDS_LABEL; show that name on
// the pill. 'OPDS' is the server default, i.e. no name was configured.
function sourcePillLabel(source) {
  if (source.id !== 'opds') return source.label;
  const serverLabel = sourceAvailability.get('opds')?.label;
  return serverLabel && serverLabel !== 'OPDS' ? serverLabel : source.label;
}

function sourceFullName(source) {
  return sourcePillLabel(source);
}

// Search Functions
// Helper: Convert quality score to star display
// Skeleton rows shown in the search view while a search request is in flight.
function skeletonResultsHTML(sourceCount = 0) {
  const row = `
    <div class="result-card skeleton-result" aria-hidden="true">
      <div class="sk-block sk-result-cover"></div>
      <div class="skeleton-result-lines">
        <div class="sk-line w-70"></div>
        <div class="sk-line w-45"></div>
        <div class="sk-line w-60"></div>
      </div>
    </div>
  `;
  const words = sourceCount > 1 ? `Searching ${sourceCount} sources…` : 'Searching…';
  return `<p class="search-loading-note" role="status">${words}</p><div class="search-results-list" aria-busy="true">${row.repeat(5)}</div>`;
}

const SEARCH_ICON = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="icon-lg"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"/></svg>';
const ERROR_ICON = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="icon-lg"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"/></svg>';
const CHECK_ICON = '<svg class="chip-check" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const STAR_ICON = '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="m10 2.5 2.3 4.9 5.2.7-3.8 3.7.9 5.3L10 14.6l-4.6 2.5.9-5.3L2.5 8.1l5.2-.7z"/></svg>';
const OPEN_ICON = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m7.5 4.5 5.5 5.5-5.5 5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ADD_TO_LIBRARY_ICON = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

// Renders an .empty-state-modern block into the results area. When `retry` is
// true a Retry button is shown and wired to re-run the current search.
function renderSearchState({ icon, title, message, retry, empty, sources }) {
  const retryBtn = retry ? '<button class="btn-primary" data-search-retry>Retry</button>' : '';
  searchResults.innerHTML = `
    <div class="empty-state-modern">
      <div class="empty-icon">${icon}</div>
      <h3>${escapeHTML(title)}</h3>
      <p>${escapeHTML(message)}</p>
      ${sources ? `<div class="search-recovery-actions">${retryBtn}
        <button type="button" class="btn-secondary" data-search-filters>Language and sources</button>
      </div>` : retryBtn}
      ${empty ? `<div class="search-recovery-actions">
        <button type="button" class="btn-primary" data-search-edit>Edit search</button>
        <button type="button" class="btn-secondary" data-search-filters>Language and sources</button>
      </div>` : ''}
    </div>`;
  if (retry) {
    searchResults.querySelector('[data-search-retry]')?.addEventListener('click', () => searchBooks());
  }
  searchResults.querySelector('[data-search-edit]')?.addEventListener('click', () => {
    searchInput?.focus();
    searchInput?.select();
  });
  searchResults.querySelector('[data-search-filters]')?.addEventListener('click', () => setFilterPanelExpanded(true));
}

function renderSearchActionState({ icon, title, message, action, actionLabel }) {
  searchResults.innerHTML = `
    <div class="empty-state-modern">
      <div class="empty-icon">${icon}</div>
      <h3>${escapeHTML(title)}</h3>
      <p>${escapeHTML(message)}</p>
      <button class="btn-primary" data-search-action="${safeAttr(action)}">${escapeHTML(actionLabel)}</button>
    </div>`;
}

function isMobileSearchLayout() {
  return window.matchMedia(MOBILE_SEARCH_MEDIA).matches;
}

function setFilterPanelExpanded(expanded, options = {}) {
  if (!filterPanel || !filterToggle) return;
  if (expanded) appliedLocally = false;
  const mobile = isMobileSearchLayout();
  filterPanel.hidden = !expanded;
  filterToggle.setAttribute('aria-expanded', String(expanded));
  if (filterScrim) filterScrim.hidden = !expanded || !mobile;
  document.body.classList.toggle('search-filters-open', expanded && mobile);

  if (mobile) {
    filterPanel.setAttribute('role', 'dialog');
    filterPanel.setAttribute('aria-modal', 'true');
    filterPanel.setAttribute('aria-labelledby', 'search-filter-title');
  } else {
    filterPanel.removeAttribute('role');
    filterPanel.removeAttribute('aria-modal');
    filterPanel.removeAttribute('aria-labelledby');
  }

  if (expanded && mobile && options.moveFocus !== false && !releaseFilterFocus) {
    requestAnimationFrame(() => {
      if (!filterPanel.hidden && isMobileSearchLayout() && !releaseFilterFocus) {
        releaseFilterFocus = trapFocus(filterPanel);
      }
    });
  } else if (!expanded || !mobile) {
    if (releaseFilterFocus) {
      const release = releaseFilterFocus;
      releaseFilterFocus = null;
      release();
    } else if (!expanded && options.restoreFocus) {
      filterToggle.focus();
    }
  }
}

function minimumSeeders() {
  return estimatesEnabled && searchFormat !== 'ebook' ? Number(minimumFilter?.value || 0) : 0;
}

function changeMinimum() {
  appliedLocally = deps.audiobooks?.refilter() || false;
  updateFilterSummary();
}

function updateFilterSummary() {
  if (!filterCount) return;
  const languageCount = languageFilter?.value && languageFilter.value !== 'en' ? 1 : 0;
  const audio = recordingsEnabled && searchFormat !== 'ebook';
  const ids = searchFormat === 'audiobook' ? [] : configuredSourceIds();
  const minimum = minimumSeeders();
  if (sourceReset) sourceReset.hidden = searchFormat === 'all' && sameSources(ids, effectiveDefaultSources()) &&
    (!estimatesEnabled || minimum === DEFAULT_MINIMUM_SEEDERS);
  const count = ids.length + Number(audio) + languageCount + Number(minimum > 0);
  filterCount.textContent = String(count);
  filterToggle?.setAttribute('aria-label', `Language and sources, ${count} selected`);
  const summary = document.getElementById('search-filter-summary');
  if (summary) {
    const language = languageFilter?.selectedOptions[0]?.textContent || 'English';
    const sources = SEARCH_SOURCES.filter(source => ids.includes(source.id)).map(source => {
      const status = latestSourceStatus[source.id];
      const label = sourceFullName(source);
      if (status?.cached) return `${label} (cached)`;
      if (status?.ok === false && status.errorCode !== 'CATALOG_VERIFICATION_REQUIRED') return `${label} (${sourceIssueWords(status)})`;
      return label;
    });
    if (audio) sources.unshift(minimum ? `Audiobooks (${minimum}+ seeders)` : 'Audiobooks');
    summary.textContent = [language, sources.length ? sources.join(', ') : 'No available sources'].join(' · ');
    if (lastSearchWorks.length && ids.some(id => latestSourceStatus[id]?.errorCode === 'CATALOG_VERIFICATION_REQUIRED')) summary.textContent += ' · Search incomplete';
  }
}

function syncSearchClearButton() {
  if (searchClearBtn) searchClearBtn.hidden = !searchInput?.value;
}

function isSearchRoute() {
  return /^#\/search(?:[/?#]|$)/.test(window.location.hash);
}

function selectedSourceIds() {
  return configuredSourceIds(
    SEARCH_SOURCES.filter(source => selectedSources.has(source.id)).map(source => source.id)
  );
}

function replaceUrl(url) {
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) window.history.replaceState(window.history.state, '', next);
}

function updateSearchUrl() {
  if (!isSearchRoute() || searchFormat === 'audiobook') return;
  const url = new URL(window.location.href);
  const query = searchInput?.value.trim() || '';
  const language = languageFilter?.value || 'en';
  const sources = selectedSourceIds();
  const sort = searchSort?.value || 'relevance';
  if (query) url.searchParams.set('q', query);
  else url.searchParams.delete('q');
  url.searchParams.set('language', language);
  if (sources.length) url.searchParams.set('sources', sources.join(','));
  else url.searchParams.delete('sources');
  url.searchParams.set('sort', sort);
  if (searchFormat === 'ebook') url.searchParams.set('format', 'ebook');
  else url.searchParams.delete('format');
  replaceUrl(url);
}

// A changed query or search filter describes a different request. Remove the
// old response immediately so the URL, controls, and visible results never
// claim to be the same search.
function invalidateSubmittedSearch() {
  appliedLocally = false;
  clearRenderedSearchResults();
  deps.audiobooks?.clearResults();
  if (downloadError) downloadError.style.display = 'none';
}

function clearSearchUrl() {
  const url = new URL(window.location.href);
  for (const key of SEARCH_URL_PARAMS) url.searchParams.delete(key);
  replaceUrl(url);
}

function hasSearchUrlState() {
  const params = new URL(window.location.href).searchParams;
  return SEARCH_URL_PARAMS.some(key => params.has(key));
}

function searchWorkspaceKey() {
  return JSON.stringify({
    format: searchFormat,
    query: searchInput?.value.trim() || '',
    language: languageFilter?.value || 'en',
    sources: selectedSourceIds(),
    sort: searchSort?.value || 'relevance'
  });
}

function hydrateSearchWorkspaceFromUrl() {
  if (!isSearchRoute()) return '';
  const url = new URL(window.location.href);
  const query = url.searchParams.get('q')?.trim() || '';
  const language = url.searchParams.get('language');
  const sort = url.searchParams.get('sort');
  const sources = url.searchParams.get('sources');

  searchFormat = url.searchParams.get('format') === 'ebook' ? 'ebook' : 'all';
  renderFormat();
  if (searchInput) searchInput.value = query;
  if (language && languageFilter && [...languageFilter.options].some(option => option.value === language)) {
    languageFilter.value = language;
  }
  if (sort && searchSort && [...searchSort.options].some(option => option.value === sort)) {
    searchSort.value = sort;
  }
  if (sources !== null) {
    selectedSources = new Set(
      sources.split(',').filter(id => SEARCH_SOURCES.some(source => source.id === id))
    );
  }
  syncSearchClearButton();
  updateFilterSummary();
  return query;
}

function clearRenderedSearchResults() {
  noEbookMatches = false;
  searchRequestVersion += 1;
  activeSearchRequest?.controller.abort();
  activeSearchRequest = null;
  searchInProgress = false;
  latestSourceStatus = {};
  lastSearchWorks = [];
  pairedWorks.clear();
  lastSearchIntent = null;
  lastSearchCorrection = null;
  workById = new Map();
  editionAlternativesByHash = new Map();
  visibleWorkCount = 0;
  searchLoadObserver?.disconnect();
  searchLoadObserver = null;
  searchLoadMore = null;
  if (searchResults) searchResults.innerHTML = '';
  if (resultsCount) resultsCount.hidden = true;
  if (searchSortWrap) searchSortWrap.hidden = true;
  if (searchBtn) searchBtn.disabled = false;
  renderSourceShelf();
}

function safeResultCoverUrl(result) {
  if (!result?.coverUrl) return '';
  try {
    const url = new URL(result.coverUrl, window.location.origin);
    if (url.origin === window.location.origin && (url.protocol === 'http:' || url.protocol === 'https:')) {
      return url.href;
    }
  } catch {}
  return '';
}

function retrySearchCoverUrl(value) {
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin ||
        !/^\/api\/search-cover\/[a-f0-9]{32}$/.test(url.pathname)) return '';
    url.searchParams.set('retry', '1');
    url.searchParams.set('cachebuster', String(Date.now()));
    return url.href;
  } catch {
    return '';
  }
}

function sortedSearchWorks() {
  const items = lastSearchWorks.filter(work => !pairedWorks.has(work.id));
  const mode = searchSort?.value || 'relevance';
  const primary = work => work.bestEdition || work;
  const compareWithinGroup = (a, b, compare) => {
    // Never let a related/about title leap ahead of authored works during an
    // author search. Sorting still applies inside each meaningful section.
    const groupRank = group => group === 'authored' ? 0 : group === 'related' ? 1 : 0;
    return groupRank(a.searchGroup) - groupRank(b.searchGroup) || compare(a, b);
  };
  if (mode === 'title') return items.sort((a, b) => compareWithinGroup(a, b, (left, right) => String(left.title || '').localeCompare(String(right.title || ''))));
  if (mode === 'author') return items.sort((a, b) => compareWithinGroup(a, b, (left, right) => String(left.author || '').localeCompare(String(right.author || ''))));
  if (mode === 'year') return items.sort((a, b) => compareWithinGroup(a, b, (left, right) => (Number(primary(right)._year) || 0) - (Number(primary(left)._year) || 0)));
  if (mode === 'source') return items.sort((a, b) => compareWithinGroup(a, b, (left, right) => {
    const sourceKey = work => (Array.isArray(work.sources) && work.sources.length ? work.sources : [primary(work).source])
      .filter(Boolean)
      .map(getSourceLabel)
      .sort()
      .join('|');
    return sourceKey(left).localeCompare(sourceKey(right));
  }));
  return items.sort((a, b) => Number(a._searchOrder) - Number(b._searchOrder));
}

function coverImage(result, eager, defer = false) {
  const url = safeResultCoverUrl(result);
  const loading = eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"';
  const source = defer ? 'data-cover-src' : 'src';
  return url ? `<img class="result-cover" data-result-cover ${source}="${safeAttr(url)}" alt="" width="200" height="300" ${loading} decoding="async" referrerpolicy="no-referrer" />` : '';
}

function editionChoices(work, alternative = false) {
  const result = work.bestEdition || work;
  const editions = Array.isArray(work.editions) && work.editions.length ? work.editions : [result];
  const sources = Array.isArray(work.sources) && work.sources.length
    ? work.sources
    : [...new Set(editions.map(edition => edition.source).filter(Boolean))];
  const versionQualifier = edition => {
    const title = String(edition.title || '');
    if (/\bunabridged\b/i.test(title)) return 'Unabridged';
    if (/\babridged\b/i.test(title)) return 'Abridged';
    if (/\b(?:adapted|adaptation|retold|retelling)\b/i.test(title)) return 'Adapted';
    if (/\boriginal (?:scroll|manuscript)\b/i.test(title)) return 'Original text';
    return '';
  };
  const summary = alternative
    ? (editions.length > 1 ? `Ebook versions (${editions.length})` : 'Ebook version')
    : `${editions.length} versions · ${sources.length} ${sources.length === 1 ? 'source' : 'sources'}`;
  return alternative || editions.length > 1
    ? `<details class="edition-disclosure">
        <summary class="edition-count">${summary}</summary>
        <ul class="edition-list" aria-label="Available versions of ${safeAttr(work.title || result.title || 'this work')}">
          ${editions.map((edition, index) => {
            const editionTitle = String(edition.title || work.title || result.title || 'Untitled');
            const publication = [edition.publisher, edition._year].filter(Boolean).join(', ');
            const metadata = [
              alternative ? '' : index === 0 ? 'Recommended' : `Version ${index + 1}`,
              edition.format ? String(edition.format).toUpperCase() : '',
              edition.language || '',
              publication,
              edition.source ? getSourceLabel(edition.source) : '',
              edition.size || '',
              versionQualifier(edition)
            ].filter(Boolean);
            const accessibleVersion = [editionTitle, ...metadata].join(', ');
            return `<li>
              <button type="button" class="edition-option${index === 0 && !alternative ? ' is-default' : ''}" data-edition-choice="${index}" data-work-id="${safeAttr(work.id)}" aria-label="Add ${safeAttr(work.title || result.title || 'book')} to library, ${safeAttr(accessibleVersion)}">
                <span class="edition-option-copy"><strong>${escapeHTML(editionTitle)}</strong><span>${escapeHTML(metadata.join(' · ') || 'Available version')}</span><span class="edition-holding" data-edition-holding hidden></span></span>
                <span class="edition-choice-icon" aria-hidden="true">${ADD_TO_LIBRARY_ICON}</span>
              </button>
            </li>`;
          }).join('')}
        </ul>
      </details>`
    : '';
}

// Group only one unambiguous, full-title and author match. The action for
// each ebook keeps its provider and edition, including shelf and retry state.
function showingSeries() {
  return recordingItems.filter(item => item.volume).length > 1;
}

function groupRecordingEditions() {
  pairedWorks.clear();
  if (!recordingResults) return;
  const separateEbooks = showingSeries();
  const rows = recordingResults.querySelectorAll('.recording-result');
  for (const row of rows) {
    delete row.dataset.workId;
    delete row.dataset.coverWorkId;
    row.querySelector('.edition-disclosure')?.remove();
  }
  recordingItems.forEach((item, index) => {
    const matches = lastSearchWorks.filter(work =>
      normalizeLibraryQuery(work.title) === normalizeLibraryQuery(item.title) &&
      (!item.language || work.editions.every(edition => !edition.language || edition.language === item.language)) &&
      findOtherEdition([item], work));
    if (matches.length !== 1 || pairedWorks.has(matches[0].id) || !rows[index]) return;
    const [work] = matches;
    // Keep every audiobook in one uninterrupted list. A matching ebook
    // can still supply artwork without moving its actions into the series.
    rows[index].dataset.coverWorkId = work.id;
    if (separateEbooks) return;
    pairedWorks.add(work.id);
    rows[index].dataset.workId = work.id;
    rows[index].insertAdjacentHTML('beforeend', editionChoices(work, true));
  });
  syncRecordingCovers();
}

// A search image may trigger catalog lookups on the server. Native lazy
// loading alone can queue several screens of them before the first paints.
function loadRecordingCover(image) {
  if (!image.dataset.coverSrc) return;
  image.loading = 'eager';
  image.src = image.dataset.coverSrc;
  delete image.dataset.coverSrc;
}

const nearbyJackets = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries, observer) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !recordingResults?.contains(target)) continue;
    observer.unobserve(target);
    loadRecordingCover(target);
  }
}, { rootMargin: '180px 0px' }) : null;

// Catalog and ebook metadata arrive independently. Use a matched edition
// only if the recording has no jacket or its own image failed to load.
function syncRecordingCovers() {
  recordingResults?.querySelectorAll('.recording-result').forEach((row, index) => {
    const shell = row.querySelector('.result-cover-shell');
    const edition = workById.get(row.dataset.coverWorkId)?.bestEdition;
    const item = recordingItems[index];
    const eager = index < 4;
    let image = shell.querySelector('img');
    if (!image) {
      shell.insertAdjacentHTML('beforeend', coverImage(item?.coverUrl ? item : edition, eager, !eager && !!nearbyJackets));
      image = shell.querySelector('img');
    } else if (image.hidden && edition) {
      tryEbookCover(image);
    }
    if (image?.dataset.coverSrc) {
      if (eager) loadRecordingCover(image);
      else nearbyJackets.observe(image);
    }
  });
  bindSearchCovers(recordingResults);
}

function tryEbookCover(image) {
  const row = image.closest('.recording-result');
  if (!row?.dataset.coverWorkId || image.dataset.alternate) return false;
  const url = safeResultCoverUrl(workById.get(row.dataset.coverWorkId)?.bestEdition);
  if (!url || url === image.src) return false;
  image.dataset.alternate = 'true';
  image.src = url;
  return true;
}

function buildResultCard(work, eagerCover = false) {
  const result = work.bestEdition || work;
  const isBest = Boolean(work.isBestMatch);
  const editionInfo = editionChoices(work);
  const metaLine = [
    result.format ? String(result.format).toUpperCase() : '',
    result.source ? getSourceLabel(result.source) : '',
    result.size,
    result._year
  ].filter(Boolean).map(value => `<span>${escapeHTML(String(value))}</span>`).join(' · ');
  const title = work.title || result.title || 'Untitled';
  const author = work.author || result.author || 'Unknown';
  const recommendedVersion = [
    result.format ? String(result.format).toUpperCase() : '',
    result.source ? `from ${getSourceLabel(result.source)}` : ''
  ].filter(Boolean).join(' ');
  const coverActionLabel = `Add ${title} to library${recommendedVersion ? `, recommended ${recommendedVersion}` : ''}`;

  return `
    <article class="result-card${isBest ? ' result-card-best' : ''}" data-work-id="${safeAttr(work.id)}">
      <button type="button" class="result-cover-shell result-cover-action" data-work-add data-work-id="${safeAttr(work.id)}" aria-label="${safeAttr(coverActionLabel)}">
        <span class="result-cover-fallback" aria-hidden="true">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.4" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25A8.966 8.966 0 0118 3.75c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
          </svg>
          <span>${escapeHTML(String(result.format || 'Book').toUpperCase())}</span>
        </span>
        ${coverImage(result, eagerCover)}
      </button>
      <div class="result-card-copy">
        ${isBest ? `<p class="result-best-match">${STAR_ICON}<span>Best match</span></p>` : ''}
        <h3 class="result-card-title">${escapeHTML(title)}</h3>
        <p class="result-card-author">${escapeHTML(author)}</p>
        ${metaLine ? `<p class="result-card-edition-meta">${metaLine}</p>` : ''}
        <p class="result-holding" data-result-holding hidden></p>
        <p class="result-import-status" data-result-import-status role="status" hidden></p>
      </div>
      <div class="result-card-action">
        <button type="button" class="result-add-btn" data-result-add data-work-id="${safeAttr(work.id)}" aria-label="${safeAttr(coverActionLabel)}"><span data-result-add-label>Add</span></button>
      </div>
      ${editionInfo}
    </article>`;
}

function workGroupLabel(group) {
  const author = lastSearchIntent?.kind === 'author' ? lastSearchIntent.author : '';
  if (group === 'authored') return author ? `Works by ${author}` : 'Works by this author';
  if (group === 'related') return author ? `Related to ${author}` : 'Related and about this author';
  return '';
}

function ensureResultGroup(group) {
  const key = group || 'results';
  let section = searchResults.querySelector(`[data-work-group="${key}"]`);
  if (section) return section.querySelector('.search-results-list');
  section = document.createElement('section');
  section.className = 'search-work-group';
  section.dataset.workGroup = key;
  const label = workGroupLabel(key);
  section.innerHTML = `${label ? `<h3 class="search-work-group-title">${escapeHTML(label)}</h3>` : ''}<div class="search-results-list"></div>`;
  searchResults.insertBefore(section, searchLoadMore || null);
  return section.querySelector('.search-results-list');
}

function updateSearchLoadMore(sorted) {
  if (!searchLoadMore) return;
  const remaining = sorted.length - visibleWorkCount;
  searchLoadMore.hidden = remaining <= 0;
  if (remaining > 0) {
    const button = searchLoadMore.querySelector('[data-search-load-more]');
    const status = searchLoadMore.querySelector('[data-search-load-status]');
    button.hidden = false;
    status.textContent = `${visibleWorkCount} of ${sorted.length} works shown`;
  }
}

function appendSearchResultBatch() {
  if (!searchResults) return;
  const sorted = sortedSearchWorks();
  if (visibleWorkCount >= sorted.length) return;
  const batch = sorted.slice(visibleWorkCount, visibleWorkCount + 20);
  let eagerCover = visibleWorkCount === 0;
  for (const work of batch) {
    const grid = ensureResultGroup(work.searchGroup);
    grid.insertAdjacentHTML('beforeend', buildResultCard(work, eagerCover));
    eagerCover = false;
  }
  visibleWorkCount += batch.length;
  bindSearchCovers();
  updateSearchLoadMore(sorted);
  updateImportActions();
}

function bindSearchCovers(container = searchResults) {
  container?.querySelectorAll('[data-result-cover]').forEach(image => {
    if (image.dataset.coverBound) return;
    image.dataset.coverBound = 'true';
    image.addEventListener('load', () => {
      image.hidden = false;
      if (container === recordingResults) {
        image.parentElement.classList.add('has-jacket');
        image.parentElement.classList.toggle('square-jacket', image.naturalWidth >= image.naturalHeight * 0.92);
      }
    });
    image.addEventListener('error', () => {
      image.hidden = true;
      if (container === recordingResults) image.parentElement.classList.remove('has-jacket', 'square-jacket');
      if (tryEbookCover(image)) return;
      if (image.dataset.coverRetryAttempted) return;
      image.dataset.coverRetryAttempted = 'true';
      const failedUrl = image.src;
      window.setTimeout(() => {
        if (!image.isConnected || image.src !== failedUrl) return;
        const retryUrl = retrySearchCoverUrl(image.currentSrc || image.src);
        if (retryUrl) image.src = retryUrl;
      }, SEARCH_COVER_RETRY_DELAY_MS);
    });
  });
}

// Keep order, focus, open version lists and import targets exactly as shown.
// Hash alone is insufficient when two providers carry the same edition.
function applySearchMetadata(updates) {
  const key = edition => JSON.stringify([edition.source, edition.hash]);
  const byEdition = new Map(updates.map(update => [key(update), update]));
  for (const work of lastSearchWorks) {
    for (const edition of [work.bestEdition, ...work.editions]) {
      const update = byEdition.get(key(edition));
      if (!update) continue;
      for (const name of ['coverUrl', 'isbn', 'openLibraryWorkKey', 'openLibraryEditionKey', 'metadataConfidence']) {
        if (update[name] != null) edition[name] = update[name];
      }
    }
  }
  searchResults.querySelectorAll('.result-card[data-work-id]').forEach((card, index) => {
    const work = workById.get(card.dataset.workId);
    if (!work || card.querySelector('[data-result-cover]')) return;
    card.querySelector('.result-cover-shell')?.insertAdjacentHTML('beforeend', coverImage(work.bestEdition, index === 0));
  });
  bindSearchCovers();
  if (recordingItems.length) syncRecordingCovers();
}

function observeSearchLoadMore() {
  searchLoadObserver?.disconnect();
  if (!searchLoadMore || !('IntersectionObserver' in window)) return;
  searchLoadObserver = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) appendSearchResultBatch();
  }, { rootMargin: '700px 0px' });
  searchLoadObserver.observe(searchLoadMore);
}

// What a result row says about its version: its import first, then whether
// the library already holds exactly this edition. Every state is in words;
// the trailing button carries the next action.
function importRowState(edition, work = edition) {
  if (activeImport(edition?.hash)) return { state: 'adding' };
  const job = latestImport(edition?.hash);
  const holdings = deps.libraryHoldings?.(edition, work) || null;
  if (job?.status === 'complete') {
    const bookId = job.result?.bookId || job.result?.book?.id;
    return { state: 'added', bookId, text: 'Added to your library' };
  }
  const reported = job?.status === 'failed' ? job.error?.existingBookId : null;
  const owned = holdings?.exact;
  if (owned) {
    return owned.onShelf
      ? { state: 'added', bookId: owned.bookId, holding: 'On My Shelf' }
      : { state: 'shared', bookId: owned.bookId, holding: 'In Shared Library' };
  }
  if (reported) return { state: 'added', bookId: reported, text: 'Already in your library' };
  // Another edition is a hint. It never stands in the way of adding this one.
  const other = holdings?.other;
  const holding = other ? (other.onShelf ? 'Another edition is on My Shelf' : 'Another edition is in Shared Library') : '';
  if (job?.status === 'failed') {
    const reason = job.error?.suggestion || job.error?.error || job.error?.message || '';
    return { state: 'failed', holding, text: `Could not add this version${reason ? `. ${reason}` : '.'}` };
  }
  return { state: 'idle', holding };
}

function editionForAction(button) {
  const work = workById.get(button.dataset.workId);
  const choice = button.dataset.editionChoice;
  const edition = choice === undefined ? work?.bestEdition : work?.editions?.[Number(choice)] || work?.bestEdition;
  return { work, edition };
}

function describeAction(button, row, name) {
  if (!button.dataset.addLabel) button.dataset.addLabel = button.getAttribute('aria-label');
  const label = {
    idle: button.dataset.addLabel,
    adding: `Adding ${name} to library`,
    added: `Open ${name}`,
    shared: `Save to My Shelf: ${name}`,
    failed: `Retry adding ${name} to library`
  }[row.state];
  const busy = row.state === 'adding' || savingToShelf.has(row.bookId);
  button.dataset.state = row.state;
  button.disabled = busy;
  button.setAttribute('aria-busy', String(busy));
  button.setAttribute('aria-label', label);
}

function setWords(element, text) {
  if (!element) return;
  element.hidden = !text;
  if (element.textContent !== text) element.textContent = text;
}

function updateImportActions() {
  for (const button of document.querySelectorAll('#search-view [data-edition-choice]')) {
    const { work, edition } = editionForAction(button);
    if (!edition) continue;
    // The work-level hint belongs to the card; a version names only itself.
    const row = importRowState(edition, null);
    describeAction(button, row, edition.title || work.title || 'book');
    // The icon alone cannot say that this press opens or saves a book.
    setWords(button.querySelector('[data-edition-holding]'), {
      added: `${row.holding || row.text} · Open`,
      shared: `${row.holding} · Save to My Shelf`,
      failed: row.text
    }[row.state] || '');
    const icon = row.state === 'added' ? OPEN_ICON : ADD_TO_LIBRARY_ICON;
    if (button.dataset.icon !== row.state) {
      button.dataset.icon = row.state;
      button.querySelector('.edition-choice-icon').innerHTML = icon;
    }
  }
  for (const card of searchResults?.querySelectorAll('.result-card[data-work-id]') || []) {
    const work = workById.get(card.dataset.workId);
    const button = card.querySelector('[data-result-add]');
    if (!work || !button) continue;
    const row = importRowState(work.bestEdition, work);
    const name = work.title || 'book';
    const label = button.querySelector('[data-result-add-label]');
    const text = { idle: 'Add', adding: 'Adding…', added: 'Open', shared: 'Save to My Shelf', failed: 'Retry' }[row.state];
    if (label.textContent !== text) label.textContent = text;
    describeAction(button, row, name);
    const cover = card.querySelector('[data-work-add]');
    if (cover) describeAction(cover, row, name);
    card.dataset.importState = row.state;
    setWords(card.querySelector('[data-result-holding]'), row.holding || '');
    const status = card.querySelector('[data-result-import-status]');
    if (status) status.dataset.state = row.state;
    setWords(status, row.state === 'adding' ? 'Adding to your library…' : row.text || '');
  }
}

const savingToShelf = new Set();

async function saveOwnedBook(bookId) {
  if (savingToShelf.has(bookId)) return;
  const focused = searchResults?.contains(document.activeElement) || recordingResults?.contains(document.activeElement)
    ? document.activeElement : null;
  savingToShelf.add(bookId);
  updateImportActions();
  try {
    await deps.saveToShelf?.(bookId);
  } finally {
    savingToShelf.delete(bookId);
    updateImportActions();
    // The button was disabled while saving, which drops keyboard focus.
    if (focused?.isConnected && document.activeElement === document.body) focused.focus({ preventScroll: true });
  }
}

document.addEventListener('xandrio:holdingschange', updateImportActions);
document.addEventListener('xandrio:importchange', updateImportActions);

function renderSearchResults() {
  if (!searchResults || !lastSearchWorks.length) return;
  groupRecordingEditions();
  searchLoadObserver?.disconnect();
  visibleWorkCount = 0;
  const correctionNotice = lastSearchCorrection?.correctedQuery
    ? `<p class="search-correction" role="status">Showing results for <strong>${escapeHTML(lastSearchCorrection.correctedQuery)}</strong></p>`
    : '';
  searchResults.innerHTML = `${correctionNotice}<div data-search-incomplete></div><div class="search-load-more" data-search-load-more-wrap hidden>
    <button type="button" class="btn-secondary search-load-more-btn" data-search-load-more>Show more works</button>
    <span data-search-load-status aria-live="polite"></span>
  </div>${catalogRecovery(true)}`;
  searchLoadMore = searchResults.querySelector('[data-search-load-more-wrap]');
  if (showingSeries()) {
    searchLoadMore.insertAdjacentHTML('beforebegin', '<h3 class="search-work-group-title">Ebooks</h3>');
  }
  if (lastSearchWorks.length > pairedWorks.size) {
    appendSearchResultBatch();
    observeSearchLoadMore();
  } else updateImportActions();
  if (searchSortWrap) searchSortWrap.hidden = lastSearchWorks.length === pairedWorks.size;
  syncResultCompleteness();
}

function failedSources() {
  return configuredSourceIds()
    .map(id => ({ id, source: SEARCH_SOURCES.find(item => item.id === id), status: latestSourceStatus[id] }))
    .filter(({ status }) => status?.ok === false);
}

function namesWithReasons(failures) {
  return failures.map(({ source, status }) => `${sourceFullName(source)} (${sourceIssueWords(status)})`).join(', ');
}

// How much of the answer is on screen: still arriving, complete, or missing
// a source. A partial list must not pass for the whole one.
function syncResultCompleteness() {
  if (!lastSearchWorks.length) return;
  if (resultsCount) {
    const versionCount = lastSearchWorks.reduce((total, work) => total + (Number(work.versionCount) || Number(work.editionCount) || 0), 0);
    const count = recordingItems.length
      ? `${recordingItems.length} ${recordingItems.length === 1 ? 'audiobook' : 'audiobooks'} · ${versionCount} ${versionCount === 1 ? 'ebook' : 'ebooks'}`
      : `${lastSearchWorks.length} ${lastSearchWorks.length === 1 ? 'work' : 'works'} · ${versionCount} ${versionCount === 1 ? 'version' : 'versions'}`;
    const text = searchInProgress ? `${count} · Searching other sources…` : count;
    if (resultsCount.textContent !== text) resultsCount.textContent = text;
    resultsCount.hidden = false;
  }
  const notice = searchResults?.querySelector('[data-search-incomplete]');
  if (!notice) return;
  // Sites that need a visit have their own notice, with links to them.
  const failures = searchInProgress ? [] : failedSources().filter(({ source }) => !source.site);
  const message = failures.length ? `Could not search ${namesWithReasons(failures)}. Other sources answered.`
    : searchCutShort && !searchInProgress ? 'The search stopped early. Some results may be missing.' : '';
  if (notice.dataset.message === message) return;
  notice.dataset.message = message;
  notice.innerHTML = message ? `<div class="search-incomplete" role="status"><p>${escapeHTML(message)}</p>
    <button type="button" class="btn-secondary" data-search-again>Retry</button></div>` : '';
}

function sameSources(a, b) {
  return a.length === b.length && a.every(id => b.includes(id));
}

function sourceSearchAvailable(id) {
  const availability = sourceAvailability.get(id);
  if (availability?.enabled === false) return false;
  if ((availability?.requiresAcknowledgement || availability?.requiresOperatorAcknowledgement) && availability?.acknowledged === false) return false;
  if (typeof availability?.searchAvailable === 'boolean') return availability.searchAvailable;
  // Some mirrors accept guest searches. A refusal offers account setup.
  if (id === 'zlibrary') return true;
  return availability?.configured !== false;
}

function configuredSourceIds(ids = [...selectedSources]) {
  return ids.filter(sourceSearchAvailable);
}

function effectiveDefaultSources() {
  const defaults = configuredSourceIds(getDefaultSearchSources());
  if (defaults.length) return defaults;
  const firstAvailable = SEARCH_SOURCES.find(source => sourceSearchAvailable(source.id));
  return firstAvailable ? [firstAvailable.id] : [];
}

// Chip status is always words: "Z-Library · offline", "Gutenberg · 12 found".
function sourceValue(source, selected, configured) {
  if (!configured) return 'not set up';
  const status = latestSourceStatus[source.id];
  if (searchInProgress && selected && !status) return '<span class="source-spinner" aria-hidden="true"></span>searching';
  if (!selected || !status) return '';
  if (status.cached) return escapeHTML(`${status.count} cached`);
  if (status.ok) return escapeHTML(`${status.count || 0} found`);
  return `<span class="source-status-dot is-issue" aria-hidden="true"></span>${escapeHTML(sourceIssueWords(status))}`;
}

// Every caller renders this as `${sourceLabel}: ${sourceIssueLabel(status)}`, so
// a label must not name its own source. The server's public errors are written
// as whole sentences for non-browser clients ("Project Gutenberg search is
// unavailable right now."), which read as a stutter once prefixed; carry the
// short form for the codes we know and only fall back to the sentence.
const SOURCE_ISSUE_LABELS = {
  ZLIB_AUTH_EXPIRED: 'Reconnect required',
  ZLIB_SEARCH_LOGIN_REQUIRED: 'Sign in required',
  SEARCH_TIMEOUT: 'Timed out',
  ZLIB_TIMEOUT: 'Timed out',
  ZLIB_UNAVAILABLE: 'Temporarily unavailable',
  ZLIB_SEARCH_DEGRADED: 'Search unavailable',
  ZLIB_RATE_LIMITED: 'Rate limited',
  ZLIB_PROTOCOL: 'Unexpected response',
  CATALOG_VERIFICATION_REQUIRED: 'Site check',
  CATALOG_UNAVAILABLE: 'Unavailable',
  GUTENBERG_SEARCH_UNAVAILABLE: 'Unavailable',
  INTERNET_ARCHIVE_SEARCH_UNAVAILABLE: 'Unavailable',
  STANDARD_EBOOKS_SEARCH_UNAVAILABLE: 'Unavailable',
  SEARCH_PROVIDER_UNAVAILABLE: 'Unavailable'
};

function sourceIssueLabel(status = {}) {
  const code = status.errorCode || status.code;
  return SOURCE_ISSUE_LABELS[code] || status.message || status.error || 'Unavailable';
}

// Short lower-case state for a chip: "offline", "timed out", "reconnect required".
function sourceIssueWords(status = {}) {
  const label = sourceIssueLabel(status);
  if (/^(unavailable|temporarily unavailable)$/i.test(label)) return 'offline';
  return label.length > 24 ? 'offline' : label.charAt(0).toLowerCase() + label.slice(1);
}

function sourceStatusMessage() {
  const issues = configuredSourceIds()
    .map(id => ({ source: SEARCH_SOURCES.find(source => source.id === id), status: latestSourceStatus[id] }))
    .filter(({ status }) => status && status.ok === false)
    .map(({ source, status }) => `${source?.label || 'Selected source'}: ${sourceIssueLabel(status)}`);
  return issues.join(' · ');
}

function renderSourceMessage() {
  if (!sourceMessage) return;
  const statusMessage = sourceStatusMessage();
  sourceMessage.textContent = sourceSelectionMessage || statusMessage;
  sourceMessage.classList.toggle('has-issue', !sourceSelectionMessage && Boolean(statusMessage));
}

function soleSourceFailure(sourceIds) {
  if (!sourceIds.length) return null;
  const failed = sourceIds
    .map(id => ({ id, status: latestSourceStatus[id] }))
    .filter(({ status }) => status && status.ok === false);
  return failed.length === sourceIds.length ? failed[0] : null;
}

// Build outgoing links from known sites. A site check in the reader's
// browser applies only there, so the return path is the existing file picker.
function catalogActions(sites, edition) {
  const links = sites.map(site => {
    const url = new URL(site.site);
    url.searchParams.set(site.queryKey, edition?.title || searchInput.value.trim());
    let book;
    if (edition?.url) {
      try { book = new URL(edition.url); } catch { /* Use the search link. */ }
    }
    const direct = book && book.origin === url.origin && !book.username && !book.password;
    return `<a class="btn-secondary" href="${safeAttr(direct ? book.href : url.href)}" target="_blank" rel="noopener noreferrer">${direct ? 'Open' : 'Search'} ${escapeHTML(site.label)} <span aria-hidden="true">↗</span></a>`;
  });
  return `<div class="search-recovery-actions catalog-actions">${links.join('')}</div>`;
}

function catalogRecovery(withResults) {
  const sites = SEARCH_SOURCES.filter(site => site.site && latestSourceStatus[site.id]?.ok === false);
  if (!sites.length) return '';
  const needsCheck = sites.every(site => latestSourceStatus[site.id].errorCode === 'CATALOG_VERIFICATION_REQUIRED');
  const reason = needsCheck ? 'A browser check is required.'
    : 'We couldn’t search ' + sites.map(site => site.label).join(' and ') + '.';
  const hint = sites.length === 1 ? 'Search directly on this site.' : 'Search directly on these sites.';
  const body = `<p>${escapeHTML(reason)} ${hint}</p>${catalogActions(sites)}`;
  if (withResults) return `<aside class="catalog-recovery"><h3>Looking for more results?</h3>${body}</aside>`;
  return `<div class="empty-state-modern"><h3>Search incomplete</h3>${body}</div>`;
}

function renderSourceFailure(sourceIds) {
  const recovery = catalogRecovery(false);
  if (recovery) {
    searchResults.innerHTML = recovery;
    return true;
  }
  const failure = soleSourceFailure(sourceIds);
  const failures = failedSources();
  if (failures.length && (!failure || failures.length > 1)) {
    const answered = SEARCH_SOURCES.filter(source => sourceIds.includes(source.id) && latestSourceStatus[source.id]?.ok).map(sourceFullName);
    renderSearchState({
      icon: ERROR_ICON,
      title: answered.length ? 'Search incomplete' : 'Sources unavailable',
      message: `${answered.length ? `No matches in ${answered.join(', ')}. ` : ''}Could not search ${namesWithReasons(failures)}.`,
      retry: true,
      sources: true
    });
    return true;
  }
  if (!failure) return false;
  const source = SEARCH_SOURCES.find(item => item.id === failure.id);
  const label = sourceIssueLabel(failure.status);
  const sourceLabel = failure.status.label || source?.label || 'Selected source';
  if (['ZLIB_SEARCH_LOGIN_REQUIRED', 'ZLIB_AUTH_EXPIRED'].includes(failure.status.errorCode)) {
    const user = getCurrentUser();
    const canConnect = !user || user.role === 'admin';
    renderSearchActionState({
      icon: ERROR_ICON,
      title: failure.status.errorCode === 'ZLIB_AUTH_EXPIRED' ? 'Reconnect Z-Library' : 'Sign in to search Z-Library',
      message: canConnect
        ? 'Connect your account or choose another source in Language and sources.'
        : 'Ask your administrator to connect Z-Library or choose another source.',
      action: canConnect ? 'zlibrary' : 'filters',
      actionLabel: canConnect ? 'Open Z-Library account' : 'Language and sources'
    });
    return true;
  }
  if (failure.id === 'zlibrary' && !sourceIds.includes('internetarchive') &&
      sourceAvailability.has('internetarchive') && sourceSearchAvailable('internetarchive') &&
      ['ZLIB_SEARCH_DEGRADED', 'ZLIB_RATE_LIMITED', 'ZLIB_UNAVAILABLE', 'ZLIB_TIMEOUT',
        'SEARCH_TIMEOUT'].includes(failure.status.errorCode)) {
    renderSearchActionState({
      icon: ERROR_ICON,
      title: failure.status.errorCode === 'ZLIB_RATE_LIMITED' ? 'Z-Library is limiting searches' : 'Z-Library search is unavailable',
      message: 'Try this search on Internet Archive or retry Z-Library later.',
      action: 'internetarchive',
      actionLabel: 'Search Internet Archive'
    });
    return true;
  }
  if (['SEARCH_TIMEOUT', 'ZLIB_TIMEOUT', 'ZLIB_UNAVAILABLE', 'ZLIB_RATE_LIMITED', 'ZLIB_SEARCH_DEGRADED',
    'GUTENBERG_SEARCH_UNAVAILABLE', 'INTERNET_ARCHIVE_SEARCH_UNAVAILABLE',
    'SEARCH_PROVIDER_UNAVAILABLE'].includes(failure.status.errorCode)) {
    renderSearchState({ icon: ERROR_ICON, title: `${sourceLabel}: ${label}`,
      message: 'Try again or choose another source in Language and sources.', retry: true });
    return true;
  }
  renderSearchActionState({
    icon: ERROR_ICON,
    title: `${sourceLabel}: ${label}`,
    message: 'Choose another available source, then try again.',
    action: 'filters',
    actionLabel: 'Language and sources'
  });
  return true;
}

function sourcePillHTML(source) {
  const availability = sourceAvailability.get(source.id);
  const configured = sourceSearchAvailable(source.id);
  const selected = configured && selectedSources.has(source.id);
  const status = latestSourceStatus[source.id];
  const value = sourceValue(source, selected, configured);
  const classes = [
    'search-source-pill',
    selected ? 'is-selected' : '',
    !configured ? 'is-off' : '',
    status && selected && !status.ok ? 'is-issue' : '',
    searchInProgress && selected && !status ? 'is-searching' : ''
  ].filter(Boolean).join(' ');
  const title = !configured
    ? (source.id === 'opds' && availability?.configured === false
      ? 'Connect your own OPDS catalog (Calibre-Web, Kavita, COPS) by setting OPDS_FEED_URL on this instance'
      : `${availability?.label || source.label} requires configuration or acknowledgement on this instance`)
    : (status && !status.ok
      ? sourceIssueLabel(status)
      : `${selected ? 'Exclude' : 'Include'} ${availability?.label || source.label}`);
  return `
    <button type="button" class="${classes}" data-search-source="${source.id}"
      aria-pressed="${selected}" ${configured ? '' : 'disabled'} title="${safeAttr(title)}">
      ${selected ? CHECK_ICON : ''}
      <span class="search-source-text"><span class="search-source-name">${escapeHTML(sourcePillLabel(source))}</span>${value ? `<span class="search-source-value"><span class="search-source-dot" aria-hidden="true">· </span>${value}</span>` : ''}</span>
    </button>`;
}

function renderSourceShelf() {
  if (!sourceControls) return;
  const rank = source => {
    if (!sourceSearchAvailable(source.id)) return 2;
    return selectedSources.has(source.id) ? 0 : 1;
  };
  const groups = SOURCE_GROUPS.map(group => ({
    group,
    sources: SEARCH_SOURCES
      .map((source, index) => ({ source, index }))
      .filter(item => sourceGroupId(item.source) === group.id)
      .sort((a, b) => rank(a.source) - rank(b.source) || a.index - b.index)
      .map(item => item.source)
  })).filter(entry => entry.sources.length);

  sourceControls.innerHTML = groups.map(({ group, sources }) => `
    <div class="search-source-group" role="group" aria-label="${safeAttr(group.label)}">
      <span class="search-source-group-label" aria-hidden="true">${escapeHTML(group.label)}</span>
      <div class="search-source-group-pills">${sources.map(sourcePillHTML).join('')}</div>
    </div>`).join('');

  renderSourceMessage();
  updateFilterSummary();
}

function resetSourceShelf() {
  selectedSources = new Set(effectiveDefaultSources());
  latestSourceStatus = {};
  sourceSelectionMessage = '';
  renderSourceShelf();
}

function normalizeSelectedSources() {
  const requested = [...selectedSources];
  if (!requested.length) {
    selectedSources = new Set(effectiveDefaultSources());
    return false;
  }
  const available = configuredSourceIds(requested);
  if (available.length === requested.length && available.length) return false;

  selectedSources = new Set(available.length ? available : effectiveDefaultSources());
  sourceSelectionMessage = 'Some requested sources are unavailable here. Available sources were selected instead.';
  return true;
}

async function loadSearchSources() {
  try {
    const data = await apiGet('/api/search/sources', { timeoutMs: PROGRESS_TIMEOUT_MS });
    sourceAvailability = new Map((data.sources || []).map(source => [source.id, source]));
  } catch (err) {
    console.warn('Search source availability unavailable:', err);
  }
  searchSourcesReady = true;
  const normalized = normalizeSelectedSources();
  if (normalized) invalidateSubmittedSearch();
  renderSourceShelf();
  updateSearchUrl();
}

function searchErrorNeedsSettings(err) {
  const code = String(err?.code || err?.errorCode || '').toUpperCase();
  const message = String(err?.message || '').toUpperCase();
  return err?.status === 403 || code === 'NO_ENABLED_SOURCES' || /POLICY|ACKNOWLEDG|CONFIG|OPERATOR|SOURCE.*DISABLED/.test(`${code} ${message}`);
}

// A second source can change ranking, group IDs and the recommended edition.
// Restore an open version list and focus by provider + edition, never by rank.
function reconcileResults(render) {
  const key = edition => JSON.stringify([edition.source, edition.hash]);
  const cards = () => document.querySelectorAll('#search-view .result-card[data-work-id]');
  const expanded = new Set();
  const active = document.activeElement;
  const shown = visibleWorkCount;
  let focus;
  for (const card of cards()) {
    const work = workById.get(card.dataset.workId);
    if (!work) continue;
    if (card.querySelector('details[open]')) expanded.add(key(work.bestEdition));
    if (card.contains(active) && !active.classList.contains('result-card-action')) {
      const choice = active.dataset.editionChoice;
      const edition = work.editions[Number(choice)] || work.bestEdition;
      focus = { id: key(edition), choice: choice !== undefined, summary: active.matches('summary'),
        cover: active.hasAttribute('data-work-add'), top: active.getBoundingClientRect().top };
    }
  }
  render();
  const sorted = sortedSearchWorks();
  const index = focus ? sorted.findIndex(w => w.editions.some(e => key(e) === focus.id)) : -1;
  while (visibleWorkCount < Math.min(sorted.length, Math.max(shown, index + 1))) appendSearchResultBatch();
  for (const card of cards()) {
    const work = workById.get(card.dataset.workId);
    const details = card.querySelector('details');
    if (details && work.editions.some(e => expanded.has(key(e)))) details.open = true;
    if (!focus) continue;
    const choice = work.editions.findIndex(e => key(e) === focus.id);
    if (choice === -1) continue;
    let next;
    if (details && focus.summary) next = details.querySelector('summary');
    else if (details && (focus.choice || choice > 0 || pairedWorks.has(work.id))) {
      details.open = true;
      next = details.querySelector('[data-edition-choice="' + choice + '"]');
    } else next = card.querySelector(focus.cover ? '[data-work-add]' : '[data-result-add]');
    next?.focus({ preventScroll: true });
    if (next) window.scrollBy(0, next.getBoundingClientRect().top - focus.top);
  }
}

function presentSearchWorks(data, { reconcile = false } = {}) {
  lastSearchWorks = data.works.map((work, index) => {
    let editions = Array.isArray(work.editions) && work.editions.length
      ? work.editions
      : work.bestEdition ? [work.bestEdition] : [];
    const bestEdition = work.bestEdition || editions[0];
    if (!bestEdition?.hash) throw new Error('Missing edition');
    if (editions[0]?.hash !== bestEdition.hash || editions[0]?.source !== bestEdition.source) {
      editions = [bestEdition, ...editions.filter(item => item.hash !== bestEdition.hash || item.source !== bestEdition.source)];
    }
    return {
      ...work,
      id: work.id || work.workIdentity || `search-work-${index}`,
      title: work.title || bestEdition?.title || 'Untitled',
      author: work.author || bestEdition?.author || 'Unknown',
      bestEdition,
      editions,
      editionCount: Number(work.editionCount) || editions.length,
      versionCount: Number(work.versionCount) || Number(work.editionCount) || editions.length,
      sources: Array.isArray(work.sources) && work.sources.length
        ? work.sources
        : [...new Set(editions.map(edition => edition.source).filter(Boolean))],
      sourceCount: Number(work.sourceCount) || new Set(editions.map(edition => edition.source).filter(Boolean)).size,
      _searchOrder: index
    };
  });
  lastSearchIntent = data.searchIntent || null;
  lastSearchCorrection = data.searchCorrection || null;
  workById = new Map(lastSearchWorks.map(work => [work.id, work]));
  editionAlternativesByHash = new Map();
  for (const work of lastSearchWorks) {
    for (const edition of work.editions) {
      if (!edition?.hash) continue;
      editionAlternativesByHash.set(edition.hash, work.editions.filter(other =>
        other !== edition && other.hash !== edition.hash &&
        edition.fallbackGroupId && other.fallbackGroupId === edition.fallbackGroupId
      ));
    }
  }
  updateSearchUrl();
  renderSearchResults();
  if (!reconcile && isMobileSearchLayout()) setFilterPanelExpanded(false);
}

function renderEmptySearch() {
  if (!noEbookMatches) return;
  if (recordingResults && !recordingResults.hidden) {
    searchResults.replaceChildren();
    return;
  }
  renderSearchState({ icon: SEARCH_ICON, title: 'No results found', message: 'Try a different title, author, or spelling.', empty: true });
}

async function searchBooks({ fromLink = false } = {}) {
  const query = searchInput.value.trim();
  if (!query) return;
  const selectedLanguage = languageFilter.value;
  const sources = configuredSourceIds();
  if (navigator.onLine === false) {
    invalidateSubmittedSearch();
    renderSearchState({ icon: ERROR_ICON, title: "You're offline",
      message: 'Reconnect to search sources. Downloaded books are in your library.', retry: true });
    return;
  }
  const requestKey = JSON.stringify({ query, language: selectedLanguage, sources, searchFormat });
  if (activeSearchRequest?.key === requestKey) return;
  noEbookMatches = false;
  // Links from earlier releases can contain an ebook query and sources.
  // Only a reader's search may also send that query to the recording catalogs.
  if (fromLink) deps.audiobooks?.clearResults();
  else if (searchFormat !== 'ebook') void deps.audiobooks?.search(query, selectedLanguage);
  if (searchFormat === 'audiobook') return;
  if (!sources.length) {
    sourceSelectionMessage = 'Choose at least one available source.';
    renderSourceShelf();
    return;
  }
  activeSearchRequest?.controller.abort();
  const controller = new AbortController();
  activeSearchRequest = { key: requestKey, controller };
  const requestVersion = ++searchRequestVersion;

  // Clear any previous download errors
  downloadError.style.display = 'none';
  searchResults.innerHTML = skeletonResultsHTML(sources.length);
  if (resultsCount) resultsCount.hidden = true;
  if (searchSortWrap) searchSortWrap.hidden = true;
  latestSourceStatus = {};
  lastSearchWorks = [];
  pairedWorks.clear();
  lastSearchIntent = null;
  lastSearchCorrection = null;
  workById = new Map();
  editionAlternativesByHash = new Map();
  searchLoadObserver?.disconnect();
  searchLoadObserver = null;
  searchLoadMore = null;
  searchInProgress = true;
  searchCutShort = false;
  searchBtn.disabled = true;
  renderSourceShelf();

  let displayed = false;
  let awaitingRest = false;
  try {
    const data = await apiSend('POST', '/api/search', { query, language: selectedLanguage, sources }, {
      headers: { 'X-Search-Progress': 'sources' },
      signal: controller.signal,
      timeoutMs: 60000,
      onRecord(frame) {
        if (requestVersion !== searchRequestVersion) return;
        if (displayed) {
          if (Array.isArray(frame.updates)) applySearchMetadata(frame.updates);
          if (frame.works?.length && !frame.partial) {
            latestSourceStatus = frame.sourceStatus || {};
            searchInProgress = false;
            awaitingRest = false;
            reconcileResults(() => presentSearchWorks(frame, { reconcile: true }));
          }
          return;
        }
        if (!Array.isArray(frame.works) || !frame.works.length) throw new Error('Missing initial search results');
        latestSourceStatus = frame.sourceStatus || {};
        searchInProgress = Boolean(frame.partial);
        awaitingRest = searchInProgress;
        presentSearchWorks(frame);
        displayed = true;
        searchBtn.disabled = false;
        renderSourceShelf();
      }
    });
    if (requestVersion !== searchRequestVersion || displayed) return;
    if (!data) throw new Error('Incomplete search response');
    latestSourceStatus = data.sourceStatus || {};

    if (data.error === 'No quality versions found, try different search') {
      searchResults.innerHTML = `
        <div class="error-box">
          <h3>Warning: No Quality Versions Found</h3>
          <p>All available versions failed quality checks. Try a different search term.</p>
        </div>
      `;
      return;
    }

    if (!Array.isArray(data.works)) throw new Error('Incomplete search response');
    if (data.works.length === 0) {
      if (renderSourceFailure(sources)) return;
      noEbookMatches = true;
      renderEmptySearch();
      return;
    }

    searchInProgress = false;
    presentSearchWorks(data);
  } catch (err) {
    // Optional metadata can fail or be cancelled after the reader starts using results.
    if (requestVersion !== searchRequestVersion || displayed) return;
    console.error('Search failed:', err);
    latestSourceStatus = Object.fromEntries(sources.map(id => [id, { id, ok: false, error: err.message }]));
    if (searchErrorNeedsSettings(err)) {
      renderSearchActionState({
        icon: ERROR_ICON,
        title: 'This source needs attention',
        message: err.message || 'Review this instance’s source policy or source configuration.',
        action: 'settings',
        actionLabel: 'Open settings'
      });
    } else {
      renderSearchState({ icon: ERROR_ICON, title: err.name === 'TimeoutError' ? 'Search timed out' : 'Search failed',
        message: 'Check your connection and try again.', retry: true });
    }
  } finally {
    if (requestVersion === searchRequestVersion) {
      activeSearchRequest = null;
      searchInProgress = false;
      searchCutShort = awaitingRest;
      searchBtn.disabled = false;
      renderSourceShelf();
      syncResultCompleteness();
    }
  }
}

/** Open Add books with this query and search the sources for it. */
export function searchOnline(query) {
  handedOverQuery = String(query || '').trim();
  if (handedOverQuery) deps.navigateTo?.('search');
}

function takeHandedOverQuery() {
  if (!handedOverQuery) return false;
  setSearchFormat('all');
  searchInput.value = handedOverQuery;
  handedOverQuery = '';
  syncSearchClearButton();
  invalidateSubmittedSearch();
  updateSearchUrl();
  // The results are the point now: keep the phone keyboard down.
  document.getElementById('search-matches').focus({ preventScroll: true });
  if (searchSourcesReady) searchBooks();
  else {
    queryAwaitingSources = searchInput.value;
    searchResults.innerHTML = skeletonResultsHTML();
  }
  return true;
}

function downloadBookFromEncodedResult(encodedResult) {
  try {
    downloadBook(decodeState(encodedResult));
  } catch (err) {
    console.error('Failed to parse retry result:', err);
  }
}

function renderDownloadRetryButtons(alternatives) {
  const retryOptions = Array.isArray(alternatives) ? alternatives : [];
  const buttons = retryOptions
    .filter(alt => alt && alt.hash)
    .slice(0, 4)
    .map((alt, index) => {
      const label = `${alt.format || 'Book'} · ${alt.title || 'Alternative version'}`;
      const safeResult = encodeState(alt);
      return `<button class="btn-secondary download-retry-btn" style="margin-top:8px;margin-right:8px" data-download-action="retry" data-result="${safeAttr(safeResult)}">${escapeHTML(label)}</button>`;
    })
    .join('');
  return buttons ? `<div class="download-retry-actions">${buttons}</div>` : '';
}

function focusDownloadError() {
  const errorBox = downloadError?.querySelector('.error-box');
  if (!errorBox) return;
  errorBox.setAttribute('role', 'alert');
  errorBox.tabIndex = -1;
  downloadError.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  errorBox.focus({ preventScroll: true });
}

// Background imports keep their activity cards. Only the latest choice in
// the unchanged search may open the player or move focus to an error.
function startDownloadProgress(result) {
  const search = searchRequestVersion;
  const request = ++latestImportRequest;
  downloadError.style.display = 'none';
  return beginImport(result, () => search === searchRequestVersion && request === latestImportRequest);
}

async function finishImport(started, progress) {
  const data = started?.jobId ? await waitForImportJob(started.jobId, progress) : started;
  const bookId = data?.bookId || data?.book?.id;
  if (!data?.success || !bookId) {
    throw data?.error ? data : new Error('The server did not confirm this import. Check your library before retrying.');
  }
  // Activity refreshes the library once, regardless of which transport wins.
  progress.complete(data);
  if (progress.ownsSearch() && typeof deps.openBook === 'function') {
    await deps.openBook(bookId).catch(error => console.warn('Opening imported book failed:', error));
  }
}

const IMPORT_STATUS_POLL_MS = 1200;
const isTerminalImportStatus = status => status === 'complete' || status === 'cancelled' || status === 'failed';

function importJobOutcome(status, progress) {
  if (status.status === 'complete') return status.result;
  if (status.status === 'cancelled') {
    progress.render(status);
    throw { code: 'IMPORT_CANCELLED' };
  }
  throw status.error || { error: 'Download failed' };
}

async function waitForImportJob(jobId, progress) {
  progress.attach(jobId);
  const initial = progress.snapshot();
  if (!initial) throw { code: 'IMPORT_CANCELLED' };
  if (isTerminalImportStatus(initial.status)) return importJobOutcome(initial, progress);
  const streamed = await streamImportJob(jobId, progress);
  if (streamed) return importJobOutcome(streamed, progress);
  while (true) {
    // The activity feed may have seen completion while this request stalled.
    const snapshot = progress.snapshot();
    if (!snapshot) throw { code: 'IMPORT_CANCELLED' };
    if (isTerminalImportStatus(snapshot.status)) return importJobOutcome(snapshot, progress);
    let status;
    try {
      status = await apiGet(`/api/download/${encodeURIComponent(jobId)}/status`, { timeoutMs: PROGRESS_TIMEOUT_MS });
    } catch (error) {
      if ([401, 403, 404].includes(error.status)) throw error;
      progress.render({ detail: 'Connection interrupted. Reconnecting to check progress…' });
      await new Promise(resolve => setTimeout(resolve, 2000));
      continue;
    }
    if (isTerminalImportStatus(status?.status)) return importJobOutcome(status, progress);
    if (status?.status !== 'running') throw new Error('Could not read import progress. Check your library before retrying.');
    progress.render(status);
    await new Promise(resolve => setTimeout(resolve, IMPORT_STATUS_POLL_MS));
  }
}

function isZLibraryConnectionRequired(error, result) {
  if (result?.source !== 'zlibrary') return false;
  if (error?.errorCode === 'ZLIB_NOT_CONFIGURED' || error?.code === 'ZLIB_NOT_CONFIGURED') return true;
  return /connect z-library|source requires configuration/i.test(String(error?.error || error?.message || ''));
}

function openZLibraryAccount() {
  document.addEventListener('xandrio:viewchange', ({ detail }) => {
    if (detail.view !== 'settings' || detail.section !== 'sources') return;
    const account = document.getElementById('zlib-account');
    account.open = true;
    account.querySelector('summary').focus({ preventScroll: true });
    account.scrollIntoView({ block: 'center' });
  }, { once: true });
  deps.navigateTo?.('settings', 'sources');
}

function renderZLibraryConnectionRequired(error) {
  downloadError.innerHTML = `
    <div class="error-box">
      <h3>Connect Z-Library to download</h3>
      <p>${escapeHTML(error?.error || error?.message || 'Connect your Z-Library account to download this edition.')}</p>
      <button type="button" class="btn-primary" data-download-action="zlibrary">Open Z-Library account</button>
    </div>
  `;
  downloadError.style.display = 'block';
  if (isSearchRoute()) focusDownloadError();
}

function downloadSelection(edition) {
  return {
    hash: edition.hash,
    title: edition.title,
    author: edition.author,
    language: edition.language || null,
    publisher: edition.publisher || null,
    isbn: edition.isbn || null,
    openLibraryWorkKey: edition.openLibraryWorkKey || null,
    metadataConfidence: edition.metadataConfidence || null,
    fallbackGroupId: edition.fallbackGroupId || null,
    format: edition.format,
    size: edition.size,
    source: edition.source,
    url: edition.url || null,
    rights: edition.rights || edition.reportedRights || null,
    license: edition.license || edition.licence || edition.reportedLicense || null,
    zlibId: edition.zlibId || null,
    gutenbergId: edition.gutenbergId || null,
    iaIdentifier: edition.iaIdentifier || null,
    iaFile: edition.iaFile || null,
    downloadUrl: edition.downloadUrl || null,
    description: edition.description || null,
    filePath: edition.filePath || null
  };
}

async function downloadBook(result) {
  if (activeImport(result.hash)) return;
  const alternatives = editionAlternativesByHash.get(result.hash) || [];
  const progress = startDownloadProgress(result);

  try {
    const filename = `${result.title.replace(/[^a-z0-9]/gi, '_')}.${result.format.toLowerCase()}`;
    const started = await apiSend('POST', '/api/download', {
      ...downloadSelection(result),
      filename,
      language: result.language || languageFilter.value || null,
      alternatives: alternatives.map(downloadSelection)
    }, { timeoutMs: 30000 });
    await finishImport(started, progress);
  } catch (err) {
    if (err.code === 'IMPORT_CANCELLED') { progress.stop(); return; }
    progress.fail(err);
    if (!progress.ownsSearch()) return;
    if (err.code === 'ZLIB_DAILY_LIMIT') {
      downloadError.innerHTML = `
        <div class="error-box">
          <h3>Z-Library daily limit reached</h3>
          <p>${escapeHTML(err.error || 'You\'ve used all your Z-Library downloads for today.')}</p>
          <p class="error-suggestion">${escapeHTML(err.suggestion || 'Wait until the daily limit resets or try another source.')}</p>
        </div>
      `;
      downloadError.style.display = 'block';

      if (isSearchRoute()) focusDownloadError();
      return;
    }

    if (isZLibraryConnectionRequired(err, result)) {
      renderZLibraryConnectionRequired(err);
      return;
    }
    if (err.existingBookId) return;
    const errorMsg = formatApiDetails(err.details, err.error || err.message || 'Download failed');
    const retryButtons = renderDownloadRetryButtons(err.retryAlternatives || alternatives);
    const site = SEARCH_SOURCES.find(source => source.site && source.id === result.source);
    const suggestion = err.suggestion || (err.status === 429 || err.code === 'ZLIB_RATE_LIMITED'
      ? 'Wait a moment and try again.'
      : err.name === 'TimeoutError' ? 'Check your library before retrying.' : 'Try again or choose a different version.');
    downloadError.innerHTML = `
      <div class="error-box">
        <h3>Could not add book</h3>
        <p>${escapeHTML(errorMsg)}</p>
        <p class="error-suggestion">${escapeHTML(suggestion)}</p>
        ${site && err.code === 'CATALOG_DOWNLOAD_UNAVAILABLE' ? catalogActions([site], result) : ''}
        ${retryButtons}
      </div>
    `;
    downloadError.style.display = 'block';

    if (isSearchRoute()) focusDownloadError();
  }
}


function getSourceLabel(source) {
  const known = SEARCH_SOURCES.find(item => item.id === source);
  return known ? sourcePillLabel(known) : 'Book source';
}


// Upload handler
async function uploadBookFile(file) {
  if (!file) return;
  const progress = startDownloadProgress({ title: file.name });
  progress.render({ label: 'Uploading file…', detail: 'Transferring file to your library.' });
  const formData = new FormData();
  formData.append('epub', file);
  try {
    const data = await new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open('POST', `${API_BASE}/api/upload`);
      for (const [key, value] of Object.entries(syncHeaders({ Prefer: 'respond-async' }))) {
        request.setRequestHeader(key, value);
      }
      request.upload.onprogress = event => {
        if (event.lengthComputable) progress.render({
          label: 'Uploading file…',
          detail: `${Math.round(event.loaded / event.total * 100)}% transferred`
        });
      };
      request.upload.onload = () => progress.render({ label: 'Processing book…', detail: 'File transferred. Waiting for processing status.' });
      request.onerror = () => reject(new Error('Connection interrupted while uploading. Try the file again.'));
      request.onabort = () => reject(new Error('Upload cancelled.'));
      request.onload = () => {
        try {
          const payload = JSON.parse(request.responseText);
          if (request.status >= 200 && request.status < 300) resolve(payload);
          else reject(Object.assign(new Error(payload.error || 'Upload failed'), payload));
        } catch (error) { reject(error); }
      };
      request.send(formData);
    });
    await finishImport(data, progress);
  } catch (error) {
    if (error.code === 'IMPORT_CANCELLED') { progress.stop(); return; }
    progress.fail(error);
    if (progress.ownsSearch() && !error.existingBookId) {
      downloadError.innerHTML = `<div class="error-box"><h3>Could not add book</h3><p>${escapeHTML(formatApiDetails(error.details, error.error || error.message || 'Upload failed'))}</p><p>${escapeHTML(error.suggestion || 'Try a different supported book file.')}</p></div>`;
      downloadError.style.display = 'block';
      if (isSearchRoute()) focusDownloadError();
    }
  } finally {
    if (fileInput) fileInput.value = '';
  }
}

function handleFileSelect(event) {
  uploadBookFile(event.target.files?.[0]);
}

function setDropZoneActive(active) {
  dropZone?.classList.toggle('is-dragging', active);
}

function resetDropZoneDragState() {
  dragDepth = 0;
  setDropZoneActive(false);
}

function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

function handleDropZoneDragEnter(event) {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  dragDepth += 1;
  setDropZoneActive(true);
}

function handleDropZoneDragOver(event) {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
}

function handleDropZoneDragLeave(event) {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) setDropZoneActive(false);
}

function handleDropZoneDrop(event) {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  const file = event.dataTransfer?.files?.[0];
  resetDropZoneDragState();
  uploadBookFile(file);
}

function renderFormat() {
  const view = document.getElementById('search-view');
  document.getElementById('search-format').hidden = !recordingsEnabled;
  document.getElementById('seeder-filter').hidden = !estimatesEnabled || searchFormat === 'ebook';
  view.classList.toggle('searching-audiobooks', searchFormat === 'audiobook');
  view.querySelectorAll('#search-format button').forEach(button => {
    const selected = button.dataset.format === searchFormat;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  searchBtn.textContent = searchFormat === 'audiobook' ? 'Search audiobooks' : 'Search';
  updateFilterSummary();
}

function setSearchFormat(format) {
  if (searchFormat === format) return;
  searchFormat = format;
  invalidateSubmittedSearch();
  renderFormat();
  if (format === 'audiobook') clearSearchUrl();
  else updateSearchUrl();
}

export function initSearch(options = {}) {
  deps = options;
  searchInput = document.getElementById('search-input');
  searchBtn = document.getElementById('search-btn');
  searchResults = document.getElementById('search-results');
  recordingResults = document.getElementById('audiobook-results');
  downloadError = document.getElementById('download-error');
  languageFilter = document.getElementById('language-filter');
  minimumFilter = document.getElementById('minimum-seeders');
  minimumFilter.value = String(DEFAULT_MINIMUM_SEEDERS);
  minimumFilter.addEventListener('change', changeMinimum);
  uploadBtn = document.getElementById('upload-btn');
  dropZone = document.getElementById('book-drop-zone');
  fileInput = document.getElementById('file-input');
  sourceControls = document.getElementById('search-source-controls');
  sourceReset = document.getElementById('search-source-reset');
  sourceMessage = document.getElementById('search-source-message');
  searchClearBtn = document.getElementById('search-clear-btn');
  filterToggle = document.getElementById('search-filter-toggle');
  filterPanel = document.getElementById('search-filter-panel');
  filterScrim = document.getElementById('search-filter-scrim');
  filterCloseBtn = document.getElementById('search-filter-close');
  filterApplyBtn = document.getElementById('search-filter-apply');
  filterCount = document.getElementById('search-filter-count');
  resultsCount = document.getElementById('search-results-count');
  searchSort = document.getElementById('search-sort');
  searchSortWrap = document.getElementById('search-sort-wrap');
  deps.audiobooks?.bindSearch({
    minimumSeeders,
    clearMinimum() {
      minimumFilter.value = '0';
      changeMinimum();
      recordingResults.querySelector('.result-card-action:enabled')?.focus({ preventScroll: true });
    },
    audiobooksOnly: () => searchFormat === 'audiobook',
    canSearchEbooks: () => configuredSourceIds().length > 0,
    searchEbooks() {
      setSearchFormat('ebook');
      void searchBooks();
    },
    onConnection(enabled, checkSeeders) {
      recordingsEnabled = enabled;
      estimatesEnabled = enabled && checkSeeders;
      if (!enabled) searchFormat = 'all';
      renderFormat();
    },
    onResults(items, draw) {
      nearbyJackets?.disconnect();
      const regroup = recordingItems.length || items.length;
      recordingItems = items;
      if (regroup && lastSearchWorks.length) {
        reconcileResults(() => { draw?.(); renderSearchResults(); });
      } else {
        draw?.();
        if (items.length) syncRecordingCovers();
        renderEmptySearch();
      }
    }
  });

  setFilterPanelExpanded(false, { moveFocus: false });
  const hasLinkedSources = isSearchRoute() && new URL(window.location.href).searchParams.has('sources');
  const initialUrlQuery = hydrateSearchWorkspaceFromUrl();

  loadSearchSources().then(() => {
    const fromLink = !queryAwaitingSources;
    const waiting = queryAwaitingSources || initialUrlQuery;
    queryAwaitingSources = '';
    if (waiting && isSearchRoute() && searchInput?.value.trim() === waiting) searchBooks({ fromLink });
  });

  document.getElementById('search-format')?.addEventListener('click', event => {
    const button = event.target.closest('[data-format]');
    if (button) setSearchFormat(button.dataset.format);
  });
  // WebKit can keep consuming navigation keys after a search field hands
  // off focus. Only handle the region itself, never its interactive controls.
  document.getElementById('search-matches').addEventListener('keydown', event => {
    if (event.target !== event.currentTarget || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const page = Math.max(1, window.innerHeight - 140);
    const step = { ArrowDown: 48, ArrowUp: -48, PageDown: page, PageUp: -page }[event.key];
    if (!step) return;
    event.preventDefault();
    // A repeated Page Down can overtake IntersectionObserver. Render the
    // next batch before the browser clamps this step to the previous end.
    if (step > 0 && searchLoadMore?.isConnected && !searchLoadMore.hidden &&
        searchLoadMore.getBoundingClientRect().top <= window.innerHeight + step) {
      appendSearchResultBatch();
    }
    window.scrollBy(0, step);
  });
  searchBtn?.addEventListener('click', searchBooks);
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || !searchInput.value.trim()) return;
    e.preventDefault();
    searchBooks();
    // Leave the text field so arrows scroll and Tab starts at the first result.
    document.getElementById('search-matches').focus({ preventScroll: true });
  });
  searchInput?.addEventListener('input', () => {
    syncSearchClearButton();
    invalidateSubmittedSearch();
    updateSearchUrl();
  });
  searchClearBtn?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    invalidateSubmittedSearch();
    updateSearchUrl();
    if (downloadError) downloadError.style.display = 'none';
    syncSearchClearButton();
    setFilterPanelExpanded(false, { moveFocus: false });
    searchInput?.focus();
  });
  filterToggle?.addEventListener('click', () => {
    setFilterPanelExpanded(filterToggle.getAttribute('aria-expanded') !== 'true');
  });
  filterScrim?.addEventListener('click', () => setFilterPanelExpanded(false, { restoreFocus: true }));
  filterCloseBtn?.addEventListener('click', () => setFilterPanelExpanded(false, { restoreFocus: true }));
  filterApplyBtn?.addEventListener('click', () => {
    setFilterPanelExpanded(false, { restoreFocus: appliedLocally });
    if (appliedLocally) return;
    if (searchInput?.value.trim()) searchBooks();
    else searchInput?.focus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && filterToggle?.getAttribute('aria-expanded') === 'true' && isMobileSearchLayout()) {
      event.preventDefault();
      setFilterPanelExpanded(false, { restoreFocus: true });
    }
  });
  const mobileSearchMedia = window.matchMedia(MOBILE_SEARCH_MEDIA);
  mobileSearchMedia.addEventListener?.('change', () => {
    setFilterPanelExpanded(false, { moveFocus: false });
  });
  languageFilter?.addEventListener('change', () => {
    updateFilterSummary();
    invalidateSubmittedSearch();
    updateSearchUrl();
  });
  searchSort?.addEventListener('change', () => {
    renderSearchResults();
    updateSearchUrl();
  });
  sourceControls?.addEventListener('click', (e) => {
    const button = e.target.closest('[data-search-source]');
    if (!button || button.disabled || searchInProgress) return;
    const sourceId = button.dataset.searchSource;
    if (selectedSources.has(sourceId)) {
      if (configuredSourceIds().length === 1) {
        sourceSelectionMessage = 'Keep at least one source selected.';
        renderSourceShelf();
        return;
      }
      selectedSources.delete(sourceId);
    } else {
      selectedSources.add(sourceId);
    }
    sourceSelectionMessage = '';
    latestSourceStatus = {};
    invalidateSubmittedSearch();
    renderSourceShelf();
    updateSearchUrl();
  });
  sourceReset?.addEventListener('click', () => {
    minimumFilter.value = String(DEFAULT_MINIMUM_SEEDERS);
    setSearchFormat('all');
    resetSourceShelf();
    invalidateSubmittedSearch();
    updateSearchUrl();
  });
  document.getElementById('search-source-all')?.addEventListener('click', () => {
    setSearchFormat('all');
    selectedSources = new Set(SEARCH_SOURCES.filter(source => sourceAvailability.has(source.id) &&
      sourceSearchAvailable(source.id)).map(source => source.id));
    sourceSelectionMessage = '';
    invalidateSubmittedSearch();
    updateSearchUrl();
  });
  document.addEventListener('xandrio:viewchange', (e) => {
    if (e.detail.view === 'search') {
      if (takeHandedOverQuery()) return;
      if (searchFormat === 'audiobook' && !hasSearchUrlState()) return;
      const previousWorkspace = searchWorkspaceKey();
      const query = hasSearchUrlState() ? hydrateSearchWorkspaceFromUrl() : '';
      const changed = previousWorkspace !== searchWorkspaceKey();
      if (changed) {
        renderSourceShelf();
        if (query && searchSourcesReady) searchBooks({ fromLink: true });
        else if (!query) invalidateSubmittedSearch();
      }
      updateSearchUrl();
    } else {
      handedOverQuery = '';
      setFilterPanelExpanded(false);
      clearSearchUrl();
    }
  });
  document.addEventListener('xandrio:client-settings', (e) => {
    // The profile can arrive after a deep link or a submitted search.
    // Do not silently replace that query's explicit choice with the defaults.
    if (e.detail.key === '*' && isSearchRoute() && (hasLinkedSources || activeSearchRequest || lastSearchWorks.length)) return;
    if (e.detail.key === 'defaultSearchSources' || e.detail.key === '*') {
      resetSourceShelf();
      updateSearchUrl();
    }
  });
  document.addEventListener('xandrio:search-sources-changed', loadSearchSources);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-search-again]')) {
      searchBooks();
      return;
    }
    const loadMore = e.target.closest('[data-search-load-more]');
    if (loadMore && searchResults?.contains(loadMore)) {
      e.preventDefault();
      appendSearchResultBatch();
      return;
    }

    const searchAction = e.target.closest('[data-search-action]');
    if (searchAction && searchResults?.contains(searchAction)) {
      if (searchAction.dataset.searchAction === 'internetarchive' && sourceSearchAvailable('internetarchive')) {
        selectedSources = new Set(['internetarchive']);
        sourceSelectionMessage = '';
        invalidateSubmittedSearch();
        updateSearchUrl();
        searchBooks();
      }
      if (searchAction.dataset.searchAction === 'zlibrary') openZLibraryAccount();
      if (searchAction.dataset.searchAction === 'settings') deps.navigateTo?.('settings');
      if (searchAction.dataset.searchAction === 'filters') setFilterPanelExpanded(true);
      return;
    }

    const workAction = e.target.closest('[data-work-add], [data-result-add], [data-edition-choice]');
    if (workAction && (searchResults?.contains(workAction) || recordingResults?.contains(workAction))) {
      e.preventDefault();
      e.stopPropagation();
      const work = workById.get(workAction.dataset.workId);
      const editionIndex = Number(workAction.dataset.editionChoice || 0);
      const edition = work?.editions?.[editionIndex] || work?.bestEdition;
      if (!edition) return;
      // A book that is already here opens or goes on the shelf. It is never
      // imported a second time.
      const row = importRowState(edition, null);
      if (row.state === 'shared') {
        void saveOwnedBook(row.bookId);
        return;
      }
      if (row.state === 'added' && row.bookId && typeof deps.openBook === 'function') {
        deps.openBook(row.bookId).catch(error => console.warn('Opening imported book failed:', error));
        return;
      }
      downloadBook(edition);
      return;
    }

    const downloadBtn = e.target.closest('[data-download-action]');
    if (downloadBtn && (searchResults?.contains(downloadBtn) || downloadError?.contains(downloadBtn))) {
      e.preventDefault();
      e.stopPropagation();
      if (downloadBtn.dataset.downloadAction === 'zlibrary') {
        openZLibraryAccount();
        return;
      }
      if (downloadBtn.dataset.result) {
        downloadBookFromEncodedResult(downloadBtn.dataset.result);
      }
    }
  });
  uploadBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    fileInput?.click();
  });
  fileInput?.addEventListener('change', handleFileSelect);
  dropZone?.addEventListener('click', () => fileInput?.click());
  onActivate(dropZone, () => fileInput?.click());
  dropZone?.addEventListener('dragenter', handleDropZoneDragEnter);
  dropZone?.addEventListener('dragover', handleDropZoneDragOver);
  dropZone?.addEventListener('dragleave', handleDropZoneDragLeave);
  dropZone?.addEventListener('drop', handleDropZoneDrop);
  window.addEventListener('dragend', resetDropZoneDragState);
}
