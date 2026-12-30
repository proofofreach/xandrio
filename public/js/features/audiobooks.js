import { apiGet, apiSend, getCurrentUser, getCurrentUserId } from '../api.js';
import { normalizeLibraryQuery } from '../util/library-search.mjs';
import { confirmSheet } from '../ui/confirm.js';
import { beginImport, latestImport, dismissImportedBook, followRecording } from './import-activity.js';
import { importPlayLabel, toggleImportPlayer } from './import-player.js';

const configPath = '/api/audiobooks/config';
const el = id => document.getElementById(id);
const admin = () => !getCurrentUser() || getCurrentUser().role === 'admin';
const recorded = book => book?.sourceFormat === 'Audiobook';
const stored = 'Leave blank to keep the saved value';

// Keep this narrower than server-side discovery. Only replay the same
// search or a whole title. Partial words must never suggest another book.
function recentMatches(previous, query, language, library) {
  const term = normalizeLibraryQuery(query);
  const current = previous && previous.expires > Date.now() && previous.owner === getCurrentUserId() &&
    previous.language === language;
  if (current && term === previous.term) return previous.items;
  const core = title => title.split(' ').filter(word => !/^(?:a|an|the|and|of)$/.test(word)).join(' ');
  const target = core(term);
  const matchesTitle = value => {
    const title = normalizeLibraryQuery(value);
    return term === title || (target.includes(' ') && target === core(title));
  };
  const recent = current ? previous.items.filter(item => matchesTitle(item.title)) : [];
  if (recent.length) return recent.map(item => ({ ...item, directMatch: true }));
  return library().filter(book => {
    if (language && language !== 'all' && book.language && language !== book.language) return false;
    const reader = normalizeLibraryQuery(book.recordingNarrator);
    return matchesTitle(book.title) || term === normalizeLibraryQuery(book.author) || term === reader ||
      (reader && term.endsWith(' ' + reader) && (normalizeLibraryQuery(book.title) + ' ').startsWith(term.slice(0, -reader.length)));
  }).slice(0, 60).map(book => ({ title: book.title, author: book.author, narrator: book.recordingNarrator,
    language: book.language, recordingId: book.id, directMatch: true, source: 'library',
    coverUrl: book.hasCover ? '/api/cover/' + encodeURIComponent(book.id) : undefined }));
}

function connectionSettings(save) {
  const form = el('audiobook-form');
  const key = el('audiobook-key');
  const catalog = el('audiobook-catalog');
  const includeCustom = el('audiobook-use-custom');
  const pirateBay = el('audiobook-pirate-bay');
  const knaben = el('audiobook-knaben');
  const manifest = el('audiobook-manifest');
  const auto = el('audiobook-auto');
  const seeders = el('audiobook-check-seeders');
  const indexSeeders = el('audiobook-check-index-seeders');
  const clear = el('audiobook-clear');
  const submit = el('audiobook-save');
  const feedback = el('audiobook-feedback');
  let settings;
  function showCatalog() {
    const all = catalog.value === 'all';
    const custom = catalog.value === 'custom' || (all && includeCustom.checked);
    const saved = settings?.customConfigured;
    el('audiobook-custom-row').hidden = !all;
    el('audiobook-pirate-bay-row').hidden = !all;
    el('audiobook-knaben-row').hidden = !all;
    el('audiobook-seeders-row').hidden = !all;
    el('audiobook-index-seeders-row').hidden = !all || !(pirateBay.checked || knaben.checked);
    el('audiobook-manifest-field').hidden = !custom;
    manifest.required = custom && !saved;
    manifest.placeholder = saved ? stored : 'https://…/manifest.json';
    const hint = el('audiobook-catalog-hint');
    hint.textContent = all
      ? custom ? 'Search your downloads, AudioBookBay and the custom catalog. TorBox checks which recordings are ready to add.'
        : 'Search your downloads and AudioBookBay. TorBox checks which recordings are ready to add.'
      : custom ? 'Your searches go to TorBox and the custom catalog. AudioBookBay is off.'
        : 'Only recordings already in your TorBox account will appear.';
  }
  function render(next) {
    settings = next;
    el('audiobook-settings').hidden = !next;
    form.reset();
    if (!next) return;
    const { configured, allowed, enabled } = next;
    const status = el('audiobook-status');
    status.textContent = !allowed ? 'Off on this server' : enabled ? 'Connected' : 'Not connected';
    status.classList.toggle('is-enabled', enabled);
    el('audiobook-settings-hint').textContent = !allowed
      ? 'Turn on sources with unverified rights status above to use TorBox.'
      : 'Only admins can search and add recordings. Add only audio you can share with everyone in this library.';
    catalog.value = !configured || next.catalog === 'audiobookbay' ? 'all' : next.catalog;
    includeCustom.checked = next.customConfigured;
    pirateBay.checked = Boolean(next.pirateBay);
    knaben.checked = Boolean(next.knaben);
    auto.checked = next.autoSearch;
    seeders.checked = next.checkSeeders;
    indexSeeders.checked = Boolean(next.checkIndexSeeders);
    key.required = !configured;
    key.placeholder = configured ? stored : '';
    submit.textContent = configured ? 'Save changes' : 'Connect TorBox';
    clear.hidden = !configured;
    for (const input of [key, catalog, includeCustom, pirateBay, knaben, auto, seeders, indexSeeders, manifest, submit]) input.disabled = !allowed;
    showCatalog();
  }
  async function change(remove) {
    if (form.hasAttribute('aria-busy')) return;
    const body = { catalog: catalog.value, autoSearch: auto.checked, checkSeeders: seeders.checked,
      checkIndexSeeders: indexSeeders.checked, pirateBay: pirateBay.checked, knaben: knaben.checked };
    if (key.value.trim()) body.apiKey = key.value.trim();
    if (catalog.value === 'all' && !includeCustom.checked) body.manifestUrl = '';
    else if (catalog.value !== 'none' && manifest.value.trim()) body.manifestUrl = manifest.value.trim();
    form.setAttribute('aria-busy', 'true');
    submit.disabled = clear.disabled = true;
    feedback.textContent = remove ? 'Disconnecting…' : 'Checking connection…';
    try {
      await save(remove ? 'DELETE' : 'PUT', remove ? null : body);
      feedback.textContent = remove ? 'Disconnected. Added audiobooks stay in the library.' : 'Saved. Search in Add books or choose a narrator in the player.';
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      key.value = manifest.value = '';
      form.removeAttribute('aria-busy');
      submit.disabled = !settings?.allowed;
      clear.disabled = false;
    }
  }
  catalog.addEventListener('change', showCatalog);
  includeCustom.addEventListener('change', showCatalog);
  pirateBay.addEventListener('change', showCatalog);
  knaben.addEventListener('change', showCatalog);
  form.addEventListener('submit', event => { event.preventDefault(); void change(false); });
  clear.addEventListener('click', () => change(true));
  el('audiobook-connection').addEventListener('toggle', event => {
    if (!event.target.open) {
      key.value = manifest.value = '';
      feedback.textContent = '';
    }
  });
  return render;
}

function text(tag, copy, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = copy;
  return node;
}

function button(label, action, primary = false) {
  const node = text('button', label, primary ? 'btn-primary' : 'btn-ghost');
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function details(item) {
  const size = !item.bytes ? '' : item.bytes >= 1e6 ? Math.ceil(item.bytes / 1e6) + ' MB' : Math.ceil(item.bytes / 1000) + ' KB';
  const catalogs = { audiobookbay: 'AudioBookBay', piratebay: 'The Pirate Bay', knaben: item.viaPirateBay ? 'The Pirate Bay via Knaben' : 'Knaben' };
  const source = item.recordingId ? 'In library' : item.source === 'torbox' ? 'TorBox' : catalogs[item.catalog] || 'Custom catalog';
  let language = item.language;
  if (language && Intl.DisplayNames) {
    try { language = new Intl.DisplayNames(document.documentElement.lang || 'en', { type: 'language' }).of(language); }
    catch { /* Keep the language code for unknown locales. */ }
  }
  return [language, item.fileCount > 1 ? item.fileCount + ' × ' + item.format : item.format, size, source].filter(Boolean).join(' · ');
}

function recordingCover() {
  const cover = text('span', '', 'result-cover-shell');
  cover.setAttribute('aria-hidden', 'true');
  const badge = text('span', '', 'result-cover-fallback');
  badge.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
    <path d="M3 15v-3a9 9 0 0 1 18 0v3"/><rect x="3" y="12" width="5" height="9" rx="2"/><rect x="16" y="12" width="5" height="9" rx="2"/>
  </svg>`;
  cover.append(badge);
  return cover;
}

async function addRecording(item) {
  const body = { selection: item.selection };
  if (item.needsRequest) {
    body.confirmRequest = await confirmSheet({
      title: [item.title, item.author].filter(Boolean).join(' · '),
      message: 'This may use a TorBox download slot. The download may not finish. Xandrio checks the audio before adding the book to the shared library.',
      confirmLabel: 'Start download', danger: false
    });
    if (!body.confirmRequest) return;
  }
  if (item.volume && item.source !== 'torbox') {
    body.confirmSet = await confirmSheet({
      title: item.title,
      message: 'TorBox saves the full set to your account. Only this book goes into the shared library.',
      confirmLabel: 'Add book', danger: false
    });
    if (!body.confirmSet) return;
  }
  const activity = beginImport({ title: item.title, hash: item.selection });
  try {
    const { jobId } = await apiSend('POST', '/api/audiobooks/import', body, { timeoutMs: 20000 });
    activity.attach(jobId);
    followRecording(jobId, item.needsRequest);
  } catch (error) {
    activity.fail({ error: error.message });
  } finally { activity.stop(); }
}

// Keep the independent Add books and narrator searches separate. A response
// belongs to the pane and book that requested it, even during navigation.
export function initAudiobooks({ getCurrentBook, getLibraryBook, getLibraryRecordings = () => [], hasOfflineBookData, openBook, updateNarration }) {
  let config, loading, revision = 0;
  let query, suggestion, switchEdition, recent, expiry;
  let searchVersion = 0, searchView;
  const offer = el('audiobook-offer');
  const results = el('audiobook-results');
  const rows = new Map();
  const renderSettings = connectionSettings(async (method, body) => {
    const version = revision;
    const next = await apiSend(method, configPath, body, { timeoutMs: 22000 });
    if (revision === version) configure(next);
  });

  function forgetRecent() {
    clearTimeout(expiry);
    recent = null;
  }

  function configure(next) {
    forgetRecent();
    if (config || !next) clearResults();
    revision++;
    loading = null;
    config = next;
    renderSettings(config);
    suggestion?.controller.abort();
    suggestion = null;
    searchView?.onConnection(Boolean(config?.enabled), Boolean(config?.checkSeeders || config?.pirateBay || config?.knaben));
    renderOffer();
  }

  async function refresh() {
    if (!admin() || navigator.onLine === false) return;
    if (!loading) {
      const version = revision;
      loading = apiGet(configPath, { timeoutMs: 6000 })
        .then(data => { if (version === revision) configure(data); })
        .catch(() => { if (version === revision) loading = null; });
    }
    await loading;
  }

  function clearResults() {
    searchVersion++;
    query?.controller.abort();
    query = null;
    rows.clear();
    results.replaceChildren();
    results.hidden = true;
    searchView?.onResults([]);
  }

  async function search(value, language, fresh = false) {
    if (!admin() || navigator.onLine === false) return;
    const version = searchVersion;
    if (!config) await refresh();
    if (version !== searchVersion || !config?.enabled) return;
    return lookup({ query: value }, language, fresh);
  }

  async function lookup(body, language, fresh = false) {
    const forBook = Boolean(body.bookId);
    if (!forBook && query?.pending && query.query === body.query && query.language === language) return;
    const state = { ...body, language, controller: new AbortController(), pending: true, started: Date.now() };
    if (forBook) {
      suggestion?.controller.abort();
      suggestion = state;
    } else {
      // At most one screen of already issued choices stays in this tab.
      // Repaint it only after submission, while fetching fresh selections.
      if (!fresh) {
        state.all = recentMatches(recent, body.query, language, getLibraryRecordings);
        state.results = filtered(state.all);
      }
      forgetRecent();
      clearResults();
      query = state;
    }
    const render = forBook ? renderOffer : renderResults;
    render();
    const { signal } = state.controller;
    let provisional = Boolean(state.results?.length);
    const matches = item => !language || language === 'all' || !item.language || item.language === language;
    const accept = frame => {
      if (signal.aborted) return;
      provisional = false;
      const all = [...(frame.results || []), ...(frame.requests || []).map(item => ({ ...item, needsRequest: true }))].filter(matches);
      // A request for the right title comes before a ready but unrelated book.
      if (!forBook) all.sort((a, b) => Number(a.directMatch === false) - Number(b.directMatch === false));
      const items = filtered(all, forBook);
      const unchanged = items.length && JSON.stringify(items) === JSON.stringify(state.results);
      Object.assign(state, frame, { all, results: items, pending: Boolean(frame.partial) });
      // A refinement can interrupt a slow catalog. Retain live checks
      // only, never extend a previous preview by showing it again.
      const remember = !forBook && (!state.pending || frame.verified);
      if (remember) forgetRecent();
      if (remember && !frame.error && el('search-view').classList.contains('active') &&
          navigator.onLine !== false && all.length) {
        const choices = frame.warnings?.length ? all.filter(item => !item.needsRequest) : all;
        recent = { term: normalizeLibraryQuery(body.query), items: choices, language, owner: getCurrentUserId(),
          expires: state.started + 90000 };
        expiry = setTimeout(forgetRecent, Math.max(0, recent.expires - Date.now()));
      }
      if (!state.pending || !unchanged) render(unchanged);
    };
    try {
      const data = await apiSend('POST', '/api/audiobooks/search', body, {
        timeoutMs: 26000, signal, onRecord: accept, headers: fresh ? { 'Cache-Control': 'no-cache' } : {}
      });
      if (data) accept(data); // Local, cached and older servers return one JSON response.
      if (state.pending && !signal.aborted) throw new Error('Search incomplete');
    } catch (error) {
      if (provisional) state.results = state.all = [];
      state.error = error.message;
      state.pending = false;
      if (!signal.aborted) render(Boolean(state.results?.length));
    }
  }

  function unavailable(item) {
    return item.needsRequest && (item.seeders === 0 || latestImport(item.selection)?.sourceUnavailable);
  }

  function filtered(items, picker = false) {
    const minimum = !picker && searchView?.minimumSeeders();
    return items.filter(item => {
      if (unavailable(item)) return false;
      if (!minimum || !item.needsRequest || item.seeders >= minimum) return true;
      const job = latestImport(item.selection);
      return job && job.status !== 'failed' && job.status !== 'cancelled';
    });
  }

  function refilter() {
    if (!query?.all) return false;
    query.results = filtered(query.all);
    renderResults();
    return true;
  }

  function currentSuggestion() {
    return suggestion && suggestion.bookId === getCurrentBook()?.id ? suggestion : null;
  }

  function localEdition(book) {
    if (book?.recordingId) return book;
    const state = currentSuggestion();
    if (state?.recordingId) return state;
    for (const item of state?.results || []) {
      const id = item.recordingId || latestImport(item.selection)?.result?.bookId;
      if (id) return { recordingId: id, recordingNarrator: item.narrator, recordingRecommended: item.recommended };
    }
    return null;
  }

  function recommended() {
    return Boolean(localEdition(getCurrentBook())?.recordingRecommended || currentSuggestion()?.results?.some(item => item.recommended));
  }

  function row(item, picker) {
    // A count can change the order. Keep each button and loaded jacket
    // attached to its selection, never to its position in the list.
    const key = item.recordingId || item.selection;
    const signature = JSON.stringify({ ...item, seeders: undefined });
    const cached = !picker && rows.get(key);
    const result = cached?.signature === signature ? cached.result : makeRow(item, picker);
    if (!picker) rows.set(key, { signature, result });
    const count = result.querySelector('.recording-seeders');
    if (count) count.textContent = item.seeders === undefined ? '' : item.seeders === null
      ? 'Seeders unknown' : item.seeders + (item.seeders === 1 ? ' seeder' : ' seeders');
    updateAction(result, item, picker);
    return result;
  }

  function makeRow(item, picker) {
    const row = picker ? text('div', '', 'recording-result') : text('article', '', 'recording-result result-card');
    const copy = text('div', '', picker ? 'recording-copy' : 'result-card-copy');
    if (picker) {
      copy.append(text('strong', item.needsRequest ? 'Audiobook' : item.recommended ? 'Recommended audiobook' : 'Possible match', 'recording-label'));
      if (!item.recommended || !item.narrator) copy.append(text('span', item.name));
    } else {
      row.append(recordingCover());
      copy.append(text('p', item.volume ? 'Audiobook · Book ' + item.volume : 'Audiobook', 'result-best-match recording-label'));
      copy.append(text('h3', item.title, 'result-card-title'));
      if (item.author) copy.append(text('p', item.author, 'result-card-author'));
    }
    if (item.narrator) copy.append(text('p', 'Read by ' + item.narrator, 'recording-label'));
    const meta = text('p', details(item), picker ? 'num' : 'result-card-edition-meta');
    if (item.needsRequest) meta.append(text('span', '', 'recording-seeders'));
    copy.append(meta);
    row.append(copy);
    return row;
  }

  // Keep loaded jackets, focused controls and open ebook editions in place
  // when the server reports a new percentage for one recording.
  const actionStates = new WeakMap();
  function updateAction(row, item, picker) {
    const job = latestImport(item.selection);
    const id = item.recordingId || job?.result?.bookId;
    const progress = job && !['failed', 'cancelled', 'complete'].includes(job.status);
    const play = importPlayLabel(job);
    const state = JSON.stringify([id, play, job?.status, job?.label, job?.step, job?.transferPercent, job?.error?.error]);
    if (state === actionStates.get(row)) return false;
    actionStates.set(row, state);
    const copy = row.querySelector(picker ? '.recording-copy' : '.result-card-copy');
    copy.querySelector('.result-import-status, .recording-error')?.remove();
    if (job?.status === 'failed') copy.append(text('span', job.error?.error || 'Could not add this audiobook.', 'recording-error'));
    const waiting = progress && item.needsRequest && (!job.step || job.step === 1);
    if (waiting && job.label) copy.append(text('p', job.label, 'recording-label result-import-status'));
    const label = id ? 'Open' : play || (waiting ? job.transferPercent || 'Pending' : progress ? 'Adding…'
      : job?.status === 'failed' ? 'Retry' : 'Add');
    const action = button(label, () => {
      if (id) return picker ? switchEdition(id) : openBook(id);
      if (!play) return addRecording(item);
      toggleImportPlayer(job);
    }, !progress || Boolean(play));
    action.disabled = Boolean(progress && !play);
    if (!id && !play && !progress && (item.needsRequest || (item.volume && item.source !== 'torbox'))) {
      action.setAttribute('aria-haspopup', 'dialog');
    }
    if (!picker) action.classList.add('result-card-action');
    const verb = waiting && job.label ? [job.label, job.transferPercent].filter(Boolean).join(' ') : label;
    action.setAttribute('aria-label', verb + ' ' + item.title + (picker ? '' : ' audiobook'));
    const previous = row.querySelector(':scope > .result-card-action');
    if (previous) {
      const focused = document.activeElement === previous;
      previous.replaceWith(action);
      if (focused && !action.disabled) action.focus({ preventScroll: true });
    } else row.append(action);
    return true;
  }

  function present(container, state, picker, keepRows = false) {
    const items = state.results || [];
    const hidden = !picker && state.all?.some(item => !items.includes(item) && !unavailable(item));
    const zip = !picker && !state.pending && state.unavailable?.some(item => item.reason === 'zip' &&
      (!item.language || !state.language || state.language === 'all' || state.language === item.language)) &&
      !items.some(item => item.directMatch && item.volume);
    if (items.length) {
      if (!keepRows) container.append(row(items[0], picker));
      let rest = container;
      if (picker && items.length > 1) {
        rest = document.createElement('details');
        rest.append(text('summary', 'Other recordings'));
        container.append(rest);
      }
      if (!keepRows) for (const item of items.slice(1)) rest.append(row(item, picker));
      const related = !picker && items.find(item => item.directMatch === false);
      if (related) {
        const complete = !state.pending && !state.error && !state.warnings?.length;
        const noDirect = complete && !zip && state.all.every(item => item.directMatch === false || unavailable(item));
        const label = noDirect ? 'No direct match. Showing related audiobooks.' : 'Related audiobooks';
        rows.get(related.recordingId || related.selection).result.before(text('p', label, 'recording-hint'));
      }
      const available = items.filter(item => !item.needsRequest && !item.recordingId && !latestImport(item.selection)?.result?.bookId);
      if (available.length) {
        const note = available.every(item => item.source !== 'torbox')
          ? 'Add saves a copy to TorBox and the shared library.'
          : available.some(item => item.source !== 'torbox')
            ? 'Add saves a shared library copy. Catalog results also go to your TorBox account.'
            : 'Add saves a copy to the shared library.';
        container.append(text('p', note, 'recording-hint'));
      }
    } else if (hidden && !state.pending) {
      const message = state.all.some(item => !unavailable(item) && item.seeders > 0)
        ? 'No recordings meet this minimum.' : 'No seeder counts available.';
      container.append(text('p', message, 'recording-hint'));
    } else if (!state.pending && !state.error && !state.warnings?.length && (picker || searchView.audiobooksOnly())) {
      if (!zip) container.append(text('p', 'No audiobook found.', 'recording-hint'));
      if (!picker && searchView.canSearchEbooks()) container.append(button('Search ebooks', searchView.searchEbooks));
    }
    if (state.pending) {
      if (picker) {
        container.append(text('p', 'Checking for recorded audiobooks…', 'recording-hint'));
      } else {
        const status = text('p', items.length ? 'Searching for more audiobooks…' : 'Searching for audiobooks…', 'recording-loading');
        const spinner = text('span', '', 'source-spinner');
        spinner.setAttribute('aria-hidden', 'true');
        status.prepend(spinner);
        container.prepend(status);
      }
      return;
    }
    if (hidden) container.append(button('Show all recordings', searchView.clearMinimum));
    if (zip) container.append(text('p', 'One matching set is a ZIP archive. Xandrio can’t play ZIP files.', 'recording-hint'));
    const warnings = state.error ? [state.error] : picker && state.warnings?.length > 1
      ? ['Couldn’t check all audiobook sources.'] : state.warnings || [];
    for (const message of warnings) container.append(text('p', message, 'recording-hint'));
    const failedImport = items.some(item => latestImport(item.selection)?.status === 'failed');
    if (warnings.length || (picker && !items.length) || failedImport) {
      container.append(button('Search again', () => picker ? lookup({ bookId: state.bookId }, null, true)
        : search(state.query, state.language, true)));
    }
  }

  function renderResults(keepRows = false) {
    // A final availability summary need not redraw cards, re-fetch jackets
    // or disturb a focused Add button or an open list of ebook editions.
    if (keepRows) {
      for (const child of [...results.children]) if (!child.classList.contains('recording-result')) child.remove();
      present(results, query, false, true);
      return;
    }
    const active = document.activeElement;
    const anchored = results.contains(active) && active.classList.contains('result-card-action');
    const top = anchored && active.getBoundingClientRect().top;
    searchView?.onResults(query?.results || [], () => {
      results.replaceChildren();
      if (query) present(results, query, false);
      results.hidden = !results.childElementCount;
    });
    if (anchored && active.isConnected && !active.disabled) {
      active.focus({ preventScroll: true });
      window.scrollBy(0, active.getBoundingClientRect().top - top);
    }
  }

  function renderOffer() {
    const book = getCurrentBook();
    const state = currentSuggestion();
    const local = localEdition(book);
    offer.replaceChildren();
    offer.hidden = !book || !(recorded(book) || local || (config?.enabled && navigator.onLine !== false));
    if (!offer.hidden && (recorded(book) || local)) {
      const playing = recorded(book);
      const narrator = playing ? book.recordingNarrator : local.recordingNarrator;
      const copy = text('div', '', 'recording-copy');
      copy.append(text('strong', !playing && local.recordingRecommended ? 'Recommended audiobook' : 'Recorded audiobook', 'recording-label'));
      if (narrator) copy.append(text('span', 'Read by ' + narrator, 'recording-label'));
      const id = playing ? book.recordingFor : local.recordingId;
      const row = text('div', '', 'recording-result');
      row.append(copy);
      if (id && navigator.onLine === false && !hasOfflineBookData(id)) {
        copy.append(text('span', 'Reconnect to open the other edition.', 'recording-label'));
      } else if (id) {
        row.append(button(playing ? 'Open ebook' : 'Open', () => switchEdition(id), !playing));
        copy.append(text('span', 'Each edition keeps its own place.', 'recording-label'));
      } else copy.append(text('span', 'This edition has a fixed narration.', 'recording-label'));
      offer.append(row);
    } else if (!offer.hidden) {
      if (state) present(offer, state, true);
      else offer.append(button('Find a recorded audiobook', () => lookup({ bookId: book.id })));
    }
    updateNarration();
  }

  async function onOpenBook() {
    const book = getCurrentBook();
    if (!book) return;
    if (recorded(book)) dismissImportedBook(book.id);
    if (!currentSuggestion() || Date.now() - suggestion.started > 9 * 60_000) {
      suggestion?.controller.abort();
      suggestion = null;
    }
    renderOffer();
    if (recorded(book) || localEdition(book) || currentSuggestion()) return;
    if (!config) await refresh();
    if (config?.enabled && config.autoSearch && book === getCurrentBook() && !currentSuggestion()
        && el('player-view').classList.contains('active') && navigator.onLine !== false) {
      void lookup({ bookId: book.id, automatic: true });
    }
  }

  document.addEventListener('xandrio:viewchange', ({ detail }) => {
    if (detail.view !== 'search') forgetRecent();
    if (detail.view === 'player') void onOpenBook();
    if (detail.view === 'settings' && detail.section === 'sources') void refresh();
    if (detail.view === 'search' && !config) void refresh();
    if (detail.view !== 'settings') el('audiobook-connection').open = false;
  });
  document.addEventListener('xandrio:search-sources-changed', refresh);
  document.addEventListener('xandrio:holdingschange', forgetRecent);
  document.addEventListener('xandrio:libraryloaded', () => {
    forgetRecent();
    const book = getCurrentBook();
    const row = book && getLibraryBook(book.id);
    if (!row || navigator.onLine === false) return;
    // Import and deletion can happen while another edition stays open.
    const fields = ['recordingId', 'recordingFor', 'recordingRecommended', 'recordingNarrator'];
    if (fields.every(field => book[field] === row[field])) return;
    for (const field of fields) book[field] = row[field];
    suggestion?.controller.abort();
    suggestion = null;
    renderOffer();
  });
  window.addEventListener('online', renderOffer);
  window.addEventListener('offline', forgetRecent);
  window.addEventListener('offline', renderOffer);
  window.addEventListener('xandrio:authscopechange', () => configure(null));
  document.addEventListener('xandrio:importchange', () => {
    forgetRecent();
    // A confirmed transfer can stall or recover while the result screen
    // stays open. Its activity card keeps the controls in either case.
    for (const state of [query, currentSuggestion()]) {
      if (!state?.all?.some(item => item.needsRequest && latestImport(item.selection))) continue;
      const visible = filtered(state.all, state === suggestion);
      if (visible.length === state.results.length && visible.every((item, i) => item === state.results[i])) continue;
      state.results = visible;
      if (state === query) renderResults();
      else renderOffer();
    }
    if (query?.results?.length) {
      let changed = false;
      results.querySelectorAll('.recording-result').forEach((row, i) => {
        if (updateAction(row, query.results[i], false)) changed = true;
      });
      if (changed) renderResults(true);
    }
    if (currentSuggestion()?.results?.some(item => latestImport(item.selection))) renderOffer();
  });
  return {
    bindSearch(view) { searchView = view; },
    search, refilter,
    clearResults, recommended,
    openPicker(openEdition) {
      switchEdition = openEdition;
      renderOffer();
    }
  };
}
