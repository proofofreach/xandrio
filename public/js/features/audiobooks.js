import { apiGet, apiSend, getCurrentUser } from '../api.js';
import { beginImport, latestImport, dismissImportedBook } from './import-activity.js';

const configPath = '/api/audiobooks/config';
const el = id => document.getElementById(id);
const admin = () => !getCurrentUser() || getCurrentUser().role === 'admin';
const recorded = book => book?.sourceFormat === 'Audiobook';
const stored = 'Leave blank to keep the saved value';

function connectionSettings(save) {
  const form = el('audiobook-form');
  const key = el('audiobook-key');
  const catalog = el('audiobook-catalog');
  const manifest = el('audiobook-manifest');
  const auto = el('audiobook-auto');
  const clear = el('audiobook-clear');
  const submit = el('audiobook-save');
  const feedback = el('audiobook-feedback');
  let settings;
  function showCatalog() {
    const custom = catalog.value === 'custom';
    const saved = settings?.catalog === 'custom';
    el('audiobook-manifest-field').hidden = !custom;
    manifest.required = custom && !saved;
    manifest.placeholder = saved ? stored : 'https://…/manifest.json';
    const hint = el('audiobook-catalog-hint');
    hint.hidden = catalog.value === 'none';
    hint.textContent = custom
      ? 'Use a trusted add-on with audiobook search and torrent hashes. Keep your TorBox key out of this URL.'
      : 'The independent AudioBookBay Stremio add-on receives your searches. Only recordings cached on TorBox are shown.';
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
    catalog.value = next.catalog;
    auto.checked = next.autoSearch;
    key.required = !configured;
    key.placeholder = configured ? stored : '';
    submit.textContent = configured ? 'Save changes' : 'Connect TorBox';
    clear.hidden = !configured;
    for (const input of [key, catalog, auto, manifest, submit]) input.disabled = !allowed;
    showCatalog();
  }
  async function change(remove) {
    if (form.hasAttribute('aria-busy')) return;
    const body = { catalog: catalog.value, autoSearch: auto.checked };
    if (key.value.trim()) body.apiKey = key.value.trim();
    if (catalog.value === 'custom' && manifest.value.trim()) body.manifestUrl = manifest.value.trim();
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

function details(item, catalog) {
  const size = item.bytes >= 1e6 ? Math.ceil(item.bytes / 1e6) + ' MB' : Math.ceil(item.bytes / 1000) + ' KB';
  const source = item.source === 'torbox' ? 'TorBox' : catalog === 'audiobookbay' ? 'AudioBookBay · TorBox' : 'Stremio · TorBox';
  let language = item.language;
  if (language && Intl.DisplayNames) {
    try { language = new Intl.DisplayNames(document.documentElement.lang || 'en', { type: 'language' }).of(language); }
    catch { /* Keep the language code for unknown locales. */ }
  }
  return [language, item.fileCount > 1 ? item.fileCount + ' × ' + item.format : item.format, size, source].filter(Boolean).join(' · ');
}

async function addRecording(item) {
  const activity = beginImport({ title: item.title, hash: item.selection });
  try {
    const { jobId } = await apiSend('POST', '/api/audiobooks/import', { selection: item.selection }, { timeoutMs: 20000 });
    activity.attach(jobId);
  } catch (error) {
    activity.fail({ error: error.message });
  } finally { activity.stop(); }
}

// Keep the independent Add books and narrator searches separate. A response
// belongs to the pane and book that requested it, even during navigation.
export function initAudiobooks({ getCurrentBook, getLibraryBook, hasOfflineBookData, openBook, updateNarration }) {
  let config, loading, revision = 0;
  let query, suggestion, closePicker;
  const offer = el('audiobook-offer');
  const results = el('audiobook-results');
  const renderSettings = connectionSettings(async (method, body) => {
    const version = revision;
    const next = await apiSend(method, configPath, body, { timeoutMs: 22000 });
    if (revision === version) configure(next);
  });

  function configure(next) {
    revision++;
    loading = null;
    config = next;
    renderSettings(config);
    clearResults();
    suggestion?.controller.abort();
    suggestion = null;
    el('search-format').hidden = !config?.enabled;
    if (!config?.enabled) el('search-format').querySelector('[data-format="ebook"][aria-pressed="false"]')?.click();
    el('audiobook-search-hint').textContent = config?.catalogConfigured
      ? 'Search your TorBox downloads and cached recordings from the Stremio catalog.'
      : 'Search your TorBox downloads by title or author.';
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
    query?.controller.abort();
    query = null;
    results.replaceChildren();
  }

  async function lookup(body) {
    const forBook = Boolean(body.bookId);
    if (!forBook && query?.pending && query.query === body.query) return;
    const state = { ...body, controller: new AbortController(), pending: true, started: Date.now() };
    if (forBook) {
      suggestion?.controller.abort();
      suggestion = state;
    } else {
      clearResults();
      query = state;
    }
    const render = forBook ? renderOffer : renderResults;
    render();
    try {
      const data = await apiSend('POST', '/api/audiobooks/search', body, { timeoutMs: 26000, signal: state.controller.signal });
      Object.assign(state, data);
    } catch (error) {
      state.error = error.message;
    }
    state.pending = false;
    if (!state.controller.signal.aborted) render();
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
    const job = latestImport(item.selection);
    const id = item.recordingId || job?.result?.bookId;
    const progress = job && !['failed', 'cancelled', 'complete'].includes(job.status);
    const row = text('div', '', 'recording-result');
    const copy = text('div', '', 'recording-copy');
    if (picker) {
      copy.append(text('strong', item.recommended ? 'Recommended audiobook' : 'Possible match', 'recording-label'));
      if (!item.recommended || !item.narrator) copy.append(text('span', item.name));
    } else {
      copy.append(text('strong', item.title));
      if (item.author) copy.append(text('span', item.author));
    }
    if (item.narrator) copy.append(text('span', 'Read by ' + item.narrator, 'recording-label'));
    copy.append(text('span', details(item, config?.catalog), 'num'));
    if (job?.status === 'failed') copy.append(text('span', job.error?.error || 'Could not add this audiobook.', 'recording-error'));
    const action = button(id ? 'Open' : progress ? 'Adding…' : job?.status === 'failed' ? 'Retry' : 'Add',
      () => id ? openBook(id) : addRecording(item), !progress);
    action.disabled = Boolean(progress);
    action.setAttribute('aria-label', action.textContent + ' ' + item.title);
    row.append(copy, action);
    return row;
  }

  function present(container, state, picker) {
    const items = state.results || [];
    if (state.pending) {
      container.append(text('p', 'Checking for recorded audiobooks…', 'recording-hint'));
      return;
    }
    if (items.length) {
      container.append(row(items[0], picker));
      let rest = container;
      if (picker && items.length > 1) {
        rest = document.createElement('details');
        rest.append(text('summary', 'Other recordings'));
        container.append(rest);
      }
      for (const item of items.slice(1)) rest.append(row(item, picker));
      const available = items.filter(item => !item.recordingId && !latestImport(item.selection)?.result?.bookId);
      if (available.length) {
        const note = available.every(item => item.source === 'stremio')
          ? 'Add saves a copy to TorBox and the shared library.'
          : available.some(item => item.source === 'stremio')
            ? 'Add saves a shared library copy. Catalog results also go to your TorBox account.'
            : 'Add saves a copy to the shared library.';
        container.append(text('p', note, 'recording-hint'));
      }
    } else if (!state.error && !state.warnings?.length) {
      container.append(text('p', 'No playable recording found.', 'recording-hint'));
    }
    for (const warning of state.error ? [state.error] : state.warnings || []) {
      container.append(text('p', warning, 'recording-hint'));
    }
    if (picker && (!items.length || state.warnings?.length || items.some(item => latestImport(item.selection)?.status === 'failed'))) {
      container.append(button('Search again', () => lookup({ bookId: state.bookId })));
    }
  }

  function renderResults() {
    results.replaceChildren();
    if (query) present(results, query, false);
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
        row.append(button(playing ? 'Open ebook' : 'Open', () => closePicker(id), !playing));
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
    if (detail.view === 'player') void onOpenBook();
    if (detail.view === 'settings' && detail.section === 'sources') void refresh();
    if (detail.view === 'search' && !config) void refresh();
    if (detail.view !== 'settings') el('audiobook-connection').open = false;
  });
  document.addEventListener('xandrio:search-sources-changed', refresh);
  document.addEventListener('xandrio:libraryloaded', () => {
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
  window.addEventListener('offline', renderOffer);
  window.addEventListener('xandrio:authscopechange', () => configure(null));
  document.addEventListener('xandrio:importchange', () => {
    if (query?.results?.some(item => latestImport(item.selection))) renderResults();
    if (currentSuggestion()?.results?.some(item => latestImport(item.selection))) renderOffer();
  });
  return {
    search: value => lookup({ query: value }),
    clearResults, recommended,
    openPicker(switchEdition) {
      closePicker = switchEdition;
      renderOffer();
    }
  };
}
