// Build the local Impeccable v2 panel from DESIGN.md and Xandrio's styles.
// Git can check out design.json before DESIGN.md, which makes the panel flag
// an unchanged preview as stale. Keep this source in Git and generate it locally.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const notes = read('DESIGN.md');
const app = read('public/index.html');
const [tokens, prose] = notes.slice(4).split('\n---\n');
// Read only the flat palette and the keys of each two-space-indented token group.
function group(heading) {
  const block = tokens.split('\n' + heading + ':\n')[1]?.split(/\n\S/)[0];
  if (!block) throw new Error('Missing DESIGN.md token group ' + heading);
  return block;
}
const colorEntries = [...group('colors').matchAll(/^  ([\w-]+): "?([^"\n]+)"?$/gm)];
const colors = Object.fromEntries(colorEntries.map(([, key, value]) => [key, value]));
if (!colors.accent || !colors['light-text']) throw new Error('Missing the DESIGN.md dark or light palette');

// Let the browser convert each documented color to OKLCH, including the
// wide-gamut accents. Only the eight-step ramps are synthesized.
async function colorMetadata() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true });
    await page.addStyleTag({ content: read('public/style-v3.css') });
    const metadata = {};
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme });
      const entries = await page.evaluate(({ colors, scheme }) => {
        const root = getComputedStyle(document.documentElement);
        const swatch = document.body.appendChild(document.createElement('div'));
        const result = {};
        const labels = {
          bg: 'Page background', surface: 'Grouped rows', 'surface-2': 'Selected row',
          'surface-inset': 'Field inset', 'surface-raised': 'Raised surface', text: 'Primary text',
          accent: 'Amber', 'accent-strong': 'Amber on hover', 'on-accent': 'Text on amber',
          'accent-text': 'Accent label', 'focus-ring': 'Keyboard focus', track: 'Unplayed track',
          'danger-fill': 'Destructive action', danger: 'Error text'
        };
        for (const [key, value] of Object.entries(colors)) {
          const light = key.startsWith('light-');
          if (light !== (scheme === 'light')) continue;
          const name = key.replace(/^light-/, '');
          if (root.getPropertyValue('--' + name).trim() !== value) {
            throw new Error('Check DESIGN.md against style-v3.css for ' + key);
          }
          swatch.style.color = `oklch(from ${value} l c h)`;
          const [, c, h] = getComputedStyle(swatch).color.slice(6, -1).split(' ').map(parseFloat);
          const chroma = c < 0.0001 ? 0 : c;
          const hue = Number.isFinite(h) ? +h.toFixed(1) : 0;
          const tonalRamp = [15, 26, 38, 49, 61, 72, 84, 95].map(l => {
            const sat = chroma * Math.min(1, l / 48, (100 - l) / 26);
            return `oklch(${l}% ${+sat.toFixed(4)} ${hue})`;
          });
          const label = labels[name] ?? name[0].toUpperCase() + name.slice(1).replaceAll('-', ' ');
          result[key] = { role: name.startsWith('accent') ? 'primary' : 'neutral',
            displayName: light ? 'Light · ' + label : label, tonalRamp };
        }
        return result;
      }, { colors, scheme });
      Object.assign(metadata, entries);
    }
    return metadata;
  } finally {
    await browser.close();
  }
}

const typeUses = {
  'large-title': 'Library scope and page headings', title1: 'Settings page titles',
  title2: 'Section titles', title3: 'Smaller headings', headline: 'Row and chapter titles',
  body: 'Reading text and settings fields', callout: 'Short supporting messages',
  subhead: 'Authors, time and status', button: 'Primary actions and segments',
  selected: 'Current destination and selected source', footnote: 'Hints, column headings and navigation labels'
};
const typographyMeta = {};
for (const [, key] of group('typography').matchAll(/^  ([\w-]+):$/gm)) {
  if (!typeUses[key]) throw new Error('Missing type example for ' + key);
  const displayName = key[0].toUpperCase() + key.slice(1).replaceAll('-', ' ').replace(/\d/, ' $&');
  typographyMeta[key] = { displayName, purpose: typeUses[key] };
}

const shelf = app.match(/data-shell-scope="shelf">\s*(<svg.+?<\/svg>)/)[1];
const play = app.match(/id="play-pause-btn"[^>]*>\s*(<svg.+?<\/svg>)/)[1];
const check = read('public/js/views/search.js').match(/const CHECK_ICON = '([^']+)'/)[1]
  .replace('class="chip-check"', 'class="ds-check"');

// The panel inserts each snippet into its own shadow root. Use the app's
// live custom properties, with a dark fallback for a standalone preview.
const components = [];
const focus = (selector, offset = 2) =>
  `${selector}:focus-visible{outline:3px solid var(--focus-ring);outline-offset:${offset}px}`;
const hover = (selector, rule) => `@media(hover:hover){${selector}:hover:not(:disabled){${rule}}}`;
const subhead = 'var(--text-subhead,.9375rem)';
const body = 'var(--text-body,1.0625rem)';
const font = 'var(--font,-apple-system,BlinkMacSystemFont,system-ui,sans-serif)';
const radius = 'var(--radius,10px)';
const target = 'var(--touch-min,45px)';
const action = `min-height:${target};border:0;border-radius:${radius};cursor:pointer;
  transition:background var(--transition,200ms),transform var(--transition,200ms)`;
const primary = selector => `${selector}{${action};font:600 ${subhead} ${font};background:var(--accent);color:var(--on-accent)}
  ${hover(selector, 'background:var(--accent-strong)')}${focus(selector)}
  ${selector}:active:not(:disabled){transform:scale(.97)}`;

function preview(refersTo, name, kind, description, html, styles) {
  if (!group('components').includes('  ' + refersTo + ':\n')) throw new Error('Unknown component ' + refersTo);
  const selector = '.ds-' + refersTo;
  const motion = styles.includes('transition:')
    ? `@media(prefers-reduced-motion:reduce){${selector},${selector} *{transition-duration:.01ms}}` : '';
  const css = (styles + motion).replace(/\s*\n\s*/g, '').replace(/var\(--([\w-]+)\)/g, (_, key) => {
    if (!colors[key]) throw new Error('Missing preview color ' + key);
    return `var(--${key},${colors[key]})`;
  });
  components.push({ name, kind, refersTo, description, html, css });
}

preview('button-primary', 'Primary action', 'button', 'Use for the main action in a group.',
  '<button type="button" class="ds-button-primary">Add</button>',
  `${primary('.ds-button-primary')}.ds-button-primary{padding:10px 20px}`);

preview('button-secondary', 'Secondary action', 'button', 'Keep the alternative beside a primary action.',
  '<button type="button" class="ds-button-secondary">Cancel</button>',
  `.ds-button-secondary{${action};padding:10px 20px;font:400 ${subhead} ${font};background:var(--surface);color:var(--text)}
   ${hover('.ds-button-secondary', 'background:var(--surface-hover,var(--surface-2))')}${focus('.ds-button-secondary')}`);

preview('button-ghost', 'Settings action', 'button', 'Use for a quiet action in a settings group.',
  '<button type="button" class="ds-button-ghost">Test connection</button>',
  `.ds-button-ghost{min-width:44px;min-height:44px;padding:0 16px;border:1px solid var(--border);background:transparent;
   color:var(--text-secondary);border-radius:8px;cursor:pointer;transition:color .2s,border-color .2s;font:400 ${subhead} ${font}}
   ${hover('.ds-button-ghost', 'border-color:var(--border-strong);color:var(--text)')}${focus('.ds-button-ghost')}`);

preview('input', 'Settings field', 'input', 'A labeled field for a value an operator can change.',
  '<input type="text" class="ds-input" aria-label="Library name" value="Library">',
  `.ds-input{box-sizing:border-box;min-width:0;width:100%;min-height:44px;padding:8px 12px;border:1px solid var(--border);
   border-radius:${radius};font:400 ${body}/1.3 ${font};background:var(--surface-inset);color:var(--text)}${focus('.ds-input')}`);

preview('sidebar-link', 'Current page', 'nav', 'The selected desktop destination uses bold text and an amber icon.',
  `<a class="ds-sidebar-link" href="#/library" aria-current="page">${shelf}<span>My Shelf</span></a>`,
  `.ds-sidebar-link{box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;min-height:44px;
   padding:0 12px;border-radius:10px;text-decoration:none;font:700 ${subhead}/var(--leading-subhead,1.25rem) ${font};
   background:var(--surface-2);color:var(--text)}
   .ds-sidebar-link svg{flex:none;width:22px;height:22px;color:var(--accent-text)}${focus('.ds-sidebar-link', -3)}`);

preview('source-selected', 'Selected book source', 'chip', 'A check and a label mark a source included in an ebook search.',
  `<button type="button" class="ds-source-selected" aria-pressed="true">${check}<span>Gutenberg</span></button>`,
  `.ds-source-selected{display:inline-flex;align-items:center;cursor:pointer;min-height:44px;gap:8px;padding:4px 12px;
   border:1.5px solid var(--text);border-radius:${radius};font:700 ${subhead}/var(--leading-subhead,1.25rem) ${font};
   background:var(--text);color:var(--bg)}.ds-check{width:18px;height:18px;flex:none}${focus('.ds-source-selected')}`);

preview('settings-card', 'Settings group', 'card', 'Group related settings with a divider between rows.',
  '<div class="ds-settings-card"><div><span>Playback</span></div><div><span>Library</span></div></div>',
  `.ds-settings-card{padding:0 16px;border-radius:14px;font:400 ${body}/1.3 ${font};background:var(--surface);color:var(--text)}
   .ds-settings-card>div{box-sizing:border-box;display:flex;align-items:center;gap:16px;min-height:56px;padding:12px 0}
   .ds-settings-card>div+div{border-top:1px solid var(--border)}`);

preview('play', 'Play', 'button', 'The central transport control on the neutral player background.',
  `<button class="ds-play" type="button" aria-label="Play">${play}</button>`,
  `.ds-play{display:inline-flex;flex:none;align-items:center;justify-content:center;padding:0;border:0;cursor:pointer;
   width:76px;height:76px;border-radius:38px;transition:scale 120ms ease-out;background:var(--accent);color:var(--on-accent)}
   .ds-play svg{width:36px;height:36px}.ds-play:active:not(:disabled){scale:.95;transition-duration:0ms}
   ${focus('.ds-play')}${hover('.ds-play', 'background:var(--accent-strong)')}`);

preview('format', 'Book format', 'nav', 'Add books searches both formats by default. Narrow the search in Language and sources.',
  '<div class="ds-format" role="group" aria-label="Book format"><button type="button" aria-pressed="true">All</button>' +
  '<button type="button" aria-pressed="false">Audiobooks</button><button type="button" aria-pressed="false">Ebooks</button></div>',
  `.ds-format{box-sizing:border-box;display:inline-grid;width:100%;grid-template-columns:1fr minmax(max-content,1.4fr) 1fr;gap:2px;padding:2px;
   border-radius:10px;border:1px solid var(--border);font:400 ${body}/1.3 ${font};background:var(--surface-inset);color:var(--text)}
   .ds-format button{cursor:pointer;min-width:44px;min-height:${target};padding:0 8px;border:0;border-radius:8px;
   background:transparent;color:var(--text-secondary);font:600 ${subhead} ${font}}
   .ds-format [aria-pressed=true]{background:var(--accent);color:var(--on-accent)}${focus('.ds-format button')}`);

preview('recording', 'Recommended audiobook', 'card', 'Show a strong match above generated voices. Open switches to the saved recording.',
  '<div class="ds-recording"><div><strong>Recommended audiobook</strong><span>Read by Lane West</span>' +
  '<span>Each edition keeps its own place.</span></div><button type="button">Open</button></div>',
  `.ds-recording{box-sizing:border-box;display:flex;gap:12px;align-items:center;padding:12px;border-radius:${radius};
   font:400 ${body}/1.3 ${font};background:var(--surface);color:var(--text)}
   .ds-recording>div{flex:1;min-width:0;display:grid;gap:4px;overflow-wrap:anywhere;color:var(--text-secondary);
   font:400 ${subhead}/var(--leading-subhead,1.25rem) ${font}}
   .ds-recording strong{color:var(--text);font:700 ${body}/var(--leading-body,1.375rem) ${font}}
   ${primary('.ds-recording button')}.ds-recording button{flex:none;padding:8px 12px}`);

const plain = text => text.replaceAll('**', '').replaceAll('`', '').trim();
const bullets = text => [...text.matchAll(/^- (.+)$/gm)].map(([, line]) => plain(line));
const [intro, characteristics] = prose.split('## Overview\n')[1].split('## Colors')[0].split('**Key Characteristics**');
const rules = bullets(prose.split("## Do's and Don'ts")[1]);
const previewData = {
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  title: 'Design System: Xandrio',
  extensions: {
    colorMeta: await colorMetadata(),
    typographyMeta,
    shadows: [
      { name: 'shadow', value: '0 10px 30px rgba(0, 0, 0, 0.5)', purpose: 'Floating hints on the dark surface' },
      { name: 'light-shadow', value: '0 10px 30px rgba(0, 0, 0, 0.18)', purpose: 'Floating hints on the light surface' }
    ],
    motion: [
      { name: 'transition', value: '200ms cubic-bezier(0.22, 1, 0.36, 1)', purpose: 'Button feedback and changes to selection' },
      { name: 'transport', value: '120ms ease-out', purpose: 'Return to full size after a press' },
      { name: 'reduced-motion', value: '0.01ms', purpose: 'Animation and transition durations with reduced motion enabled' }
    ],
    breakpoints: [
      { name: 'sidebar-min-height', value: '500px' },
      { name: 'short-portrait-max-height', value: '640px' },
      { name: 'sidebar-min-width', value: '760px' },
      { name: 'docked-player-min-width', value: '1200px' }
    ]
  },
  components,
  narrative: {
    northStar: intro.match(/Creative North Star: "([^"]+)"/)[1],
    overview: plain(intro.trim().split('\n\n').slice(1).join('\n\n')),
    keyCharacteristics: bullets(characteristics),
    rules: [],
    dos: rules.filter(line => line.startsWith('Do ')),
    donts: rules.filter(line => line.startsWith("Don't "))
  }
};

writeFileSync(new URL('design.json', import.meta.url), JSON.stringify(previewData, null, 2) + '\n');
console.log(`Built ${components.length} Impeccable previews in .impeccable/design.json`);
