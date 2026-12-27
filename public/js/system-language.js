import { getClientSettings } from './client-settings.js';
import chinese from './zh-CN.js';

// Static copy belongs to the shell. After boot only translate known interface
// controls, never arbitrary content such as a book or chapter named "Home".
const dynamicCopy = [
  'button', 'button > .label', '[role="menuitem"]', '.sheet-done', '#confirm-sheet-message',
  '.voice-filter > span', '.voice-filter option', '.voice-facet-label', '.voice-empty',
  '.voice-more-toggle span', '.voice-settings-filters summary span', '.voice-pill',
  '.voice-readiness', '.voice-card-meta', '.voice-section-title', '#voice-filter-count',
  '#settings-voice-hint', '#settings-identity-detail', '#app-version-status', '.provider-status-badge',
  '.settings-menu-value:not(#settings-voice-summary)', '.settings-badge', '.settings-status',
  '#audiobook-settings-hint', '#audiobook-catalog-hint', '#audiobook-feedback', '.edition-count',
  '.recording-label', '.recording-hint', '.recording-error', '.recording-seeders', '#audiobook-offer summary', '#player-narration-ready',
  '[data-import-label]', '[data-import-detail]',
  '.pl-card-title', '.pl-card-sub', '#chapter-trigger-ordinal', '#chapter-sheet-title',
  '#library-scope-label', '#library-title-text', '#library-count', '#search-results-count', '#search-filter-summary',
  '.stat-tile-label', '.rail-heading', '.stats-recent-badge', '.status-state', '.book-status',
  '.empty-state-modern h2', '.empty-state-modern h3', '.empty-state-modern p', '.library-divider',
  '[data-search-online-label]', '[data-result-holding]', '[data-edition-holding]', '[data-result-import-status]',
  '[data-result-add-label]', '.search-incomplete p', '.toast', '.search-error h3',
  '.search-error p', '.book-menu-label', '.pl-tool-label', '.settings-pane-back'
].join(',');
const attributes = ['aria-label', 'placeholder', 'title'];
const replacements = new WeakMap();
const shellText = new WeakSet();

function translate(source) {
  const key = source.trim().replace(/\s+/g, ' ');
  if (!key || key.length > 600) return source;
  const value = Object.hasOwn(chinese, key) ? chinese[key] : key
    .replace(/^(\d+) enabled · (\d+) need setup$/, '已启用 $1 个，待设置 $2 个')
    .replace(/^(\d+) enabled$/, '已启用 $1 个')
    .replace(/^(\d+) paired$/, '已配对 $1 台')
    .replace(/^Admin · @/, '管理员 · @')
    .replace(/^Member · @/, '成员 · @')
    .replace(/^Chapter (\d+) of (\d+)$/, '第 $1 章，共 $2 章')
    .replace(/^Chapter (\d+) · ([\d:]+)$/, '第 $1 章 · $2')
    .replace(/^Moved from Chapter (\d+) · ([\d:]+)$/, '已离开第 $1 章 · $2')
    .replace(/^(.+)\. About this book$/, '$1。关于本书')
    .replace(/^Preparing (\d+) of (\d+) segments$/, '正在准备音频片段 $1 / $2')
    .replace(/^(\d+) books?$/, '$1 本书')
    .replace(/^(\d+) devices?$/, '$1 台设备')
    .replace(/^(\d+) accounts?$/, '$1 个账号')
    .replace(/^(\d+) minutes?$/, '$1 分钟')
    .replace(/^(\d+) works? · (\d+) versions?$/, '$1 部作品 · $2 个版本')
    .replace(/^(\d+) works? · (\d+) versions? · Searching other sources…$/, '$1 部作品 · $2 个版本 · 正在搜索其他来源…')
    .replace(/^(\d+) audiobooks? · (\d+) ebooks?$/, '$1 本有声书 · $2 本电子书')
    .replace(/^(\d+) audiobooks? · (\d+) ebooks? · Searching other sources…$/, '$1 本有声书 · $2 本电子书 · 正在搜索其他来源…')
    .replace(/^Ebook versions \((\d+)\)$/, '电子书版本（$1）')
    .replace(/^Audiobook · Book (\d+)$/, '有声书 · 第 $1 部')
    .replace(/^Request (.+) audiobook$/, '请求下载有声书《$1》')
    .replace(/^(\d+) seeders?$/, '$1 个做种者')
    .replace(/^([^·]+) · Audiobooks \((\d+)\+ seeders\)(, |$)/, '$1 · 有声书（至少 $2 个做种者）$3')
    .replace(/^(<?\d+% · )?TorBox hasn’t found anyone sharing a complete copy yet\. We’ll keep checking\. /, '$1TorBox 尚未找到分享完整文件的用户。我们会继续检查。')
    .replace(/Cancel stops the library import\. Manage the download in TorBox\.$/, '取消仅停止导入书库。请在 TorBox 中管理下载。')
    .replace(/^([^·]+) · Audiobooks(, |$)/, '$1 · 有声书$2')
    .replace(/^Search online for “([^]+)”$/, '在线搜索“$1”')
    .replace(/^Save to My Shelf: ([^]+)$/, '保存到我的书架：$1')
    .replace(/^Language and sources, (\d+) selected$/, '语言和来源，已选 $1 项')
    .replace(/^No matches in ([^]+?)\. Could not search ([^]+)\.$/, '在 $1 中没有匹配结果。无法搜索 $2。')
    .replace(/^Could not search ([^]+)\. Other sources answered\.$/, '无法搜索 $1。其他来源已返回结果。')
    .replace(/^Could not search ([^]+)\.$/, '无法搜索 $1。')
    .replace(/^(\d+) matching voices?$/, '$1 个匹配的声音')
    .replace(/^Read by (.+)$/, '由 $1 朗读')
    .replace(/^Preview (.+)$/, '试听 $1')
    .replace(/^Use (Kokoro .+)$/, '使用 $1')
    .replace(/^Skip back (\d+) seconds$/, '后退 $1 秒')
    .replace(/^Skip forward (\d+) seconds$/, '前进 $1 秒')
    .replace(/^(.+×) · Skip (\d+) s$/, '$1 · 快进快退 $2 秒');
  return value === key ? source : source.replace(source.trim(), () => value);
}

function render(node, enabled) {
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node.ownerElement;
  if (!element || element.closest('[translate="no"]')) return;
  const last = replacements.get(node);
  if (last && last.translated === node.nodeValue) {
    if (!enabled) {
      node.nodeValue = last.source;
      replacements.delete(node);
    }
    return;
  }
  if (!enabled || (node.nodeType === Node.TEXT_NODE && !shellText.has(node) && !element.matches(dynamicCopy))) return;
  const source = node.nodeValue;
  const translated = element.matches('.voice-card-meta, .voice-filters-active, [data-edition-holding]')
    ? source.split(' · ').map(translate).join(' · ') : translate(source);
  if (source === translated) return;
  replacements.set(node, { source, translated });
  node.nodeValue = translated;
}

function visit(root, enabled, initial = false) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = root; node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.data.trim()) continue;
      if (initial) shellText.add(node);
      render(node, enabled);
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      for (const name of attributes) {
        const attr = node.getAttributeNode(name);
        if (attr) render(attr, enabled);
      }
    }
  }
}

export function initSystemLanguage() {
  let current;
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        const attr = record.target.getAttributeNode(record.attributeName);
        if (attr) render(attr, true);
      } else if (record.type === 'characterData') render(record.target, true);
      else for (const node of record.addedNodes) visit(node, true);
    }
  });
  function apply() {
    const choice = getClientSettings().systemLanguage;
    const enabled = choice === 'zh-CN' || (choice === 'auto' && /^zh(?:-|$)/i.test(navigator.language));
    if (enabled === current) return;
    observer.disconnect();
    document.documentElement.lang = enabled ? 'zh-CN' : 'en';
    visit(document.documentElement, enabled, current === undefined);
    current = enabled;
    if (enabled) observer.observe(document.body, {
      subtree: true, childList: true, characterData: true, attributeFilter: attributes
    });
  }
  document.addEventListener('xandrio:client-settings', apply);
  window.addEventListener('languagechange', apply);
  apply();
}
