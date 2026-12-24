#!/usr/bin/env node
'use strict';
// Failures to detect before changing the planner: ambiguous headings read as
// numerals, language leaking across the worker cache, a second interpretation
// at the engine, corrupted numbers, destructive joins and unreplayable repairs.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { buildSimplePdf } = require('../test/fixtures/simple-pdf');
const { evaluateBakeoffVersion } = require('./lib/import-bakeoff-evaluator');
const ChunkedTTS = require('../lib/chunked-tts');
const { createEngineAdapterRegistry } = require('../lib/tts-engine-adapters');
const { narrationRenderRecipe } = require('../lib/narration-render-recipe');
const { planSplitChunks } = require('../lib/chunk-planner');
const { normalizedNarrationText } = require('../lib/extraction-result');
const { reprocessPdfSourceDocument } = require('../lib/pdf-extraction');
const { applyPronunciationRules, createPronunciationService } = require('../lib/pronunciation-repair');
const root = path.resolve(__dirname, '..');
const results = [];
const digest = value => createHash('sha256').update(value).digest('hex');
const compact = value => value.replace(/\s+/g, ' ').trim();
function check(name, ok, detail) {
  results.push({ name, pass: Boolean(ok), detail });
  if (!ok) console.error('FAIL', name, JSON.stringify(detail)?.slice(0, 320));
}

const cases = [
  ['MY name is Sam and this is my story.', 'My name is Sam and this is my story.'],
  ['“MY OWN WAY,” HE SAID. IT’S NOT A NEW IDEA.', '“My Own Way,” He Said. It’s Not A New Idea.'],
  ["I'M SURE WE'RE READY. DON'T GO.", "I'm Sure We're Ready. Don't Go."],
  ['The FBI, CIA, US, UK, AI, BBC, DNA, TV, XYZ and MY42.', 'The FBI, CIA, US, UK, AI, BBC, DNA, TV, XYZ and MY42.'],
  ['IT support can help US. They work in the US.', 'IT support can help Us. They work in the US.'],
  ['MY THE AND. Une autre histoire.', 'MY THE AND. Une autre histoire.', 'fr'],
  ['The book I read had a good chapter mix.', 'The book I read had a good chapter mix.'],
  ['The part I played was quite short.', 'The part I played was quite short.'],
  // These travel through the worker, chunk planner and engine recipe. A
  // citation suffix must not turn the "i" in ordinary words into a number.
  ...[
    'Every part is slightly different. Each part in the plan matters.',
    'The arrangement of parts is important. Place the parts in order.',
    'Check each part. In short, leave nothing out.',
    'They assembled the parts.\n\nIn the morning, they tried again.',
    'The article is about art in schools. The division of work matters.',
    'It is an art. It requires practice.',
    'An amendment to the schedule is overdue. Art is for everyone.',
    'I did my part. I will do it again.',
    'Read the part I’ve marked and look at the art I liked.'
  ].map(input => [input, compact(input)]),
  ['EVERY PART IS IMPORTANT.', 'Every Part Is Important.'],
  ['EVERY PART IS A WHOLE. THAT PART IS.', 'Every Part Is A Whole. That Part Is.'],
  ['See Part IV, Pt. IIA and Article IX.', 'See Part four, Part two A and Article nine.'],
  ['See Parts IA–IB and parts iv–vi.', 'See Parts one A through one B and Parts four through six.'],
  ['See parts I–V for details. See PART IA.', 'See Parts one through five for details. See Part one A.'],
  ['Part I opens here. Part II ends here.', 'Part one opens here. Part two ends here.'],
  ['Part IV—in particular, the ending.', 'Part four—in particular, the ending.'],
  ['See Part IIII and Parts IV–IIII.', 'See Part IIII and Parts IV–IIII.'],
  ['See PART IV and PT IIA.', 'See Part four and Part two A.'],
  ['The last part is short. See Part VI.', 'The last part is short. See Part six.'],
  ['I\nnever knew the truth.', 'I never knew the truth.'],
  [
    'Read chapters iv–v and chapter ⅸ before dawn.',
    'Read chapters four through five and chapter nine before dawn.'
  ],
  ['He liked a good mix and a civil conversation.', 'He liked a good mix and a civil conversation.'],
  ['X-rays were taken at the hospital.', 'X-rays were taken at the hospital.'],
  ['I—I froze in the doorway.', 'I—I froze in the doorway.'],
  [
    'MIX: THE FINAL CUT\n\nThe night was still.',
    'MIX: The Final Cut The night was still.',
    'en',
    'MIX: The Final Cut: The night was still.'
  ],
  ['Chapter Ⅳ. The traveller returned at midnight.', 'Chapter four. The traveller returned at midnight.'],
  [
    'Chapter IV. Henry IV sent Louis XIV a letter.',
    'Chapter four. Henry the fourth sent Louis the fourteenth a letter.'
  ],
  [
    'Volume IX contains Chapters II–IV and Book VI.',
    'Volume nine contains Chapters two through four and Book six.'
  ],
  ['The nurse changed an IV drip near Room IV.', 'The nurse changed an IV drip near Room IV.'],
  ['Use a CD player with a MIX switch and a Civic.', 'Use a CD player with a MIX switch and a Civic.'],
  ['Chapter IIII has a malformed heading.', 'Chapter IIII has a malformed heading.'],
  ['The price was $ 12.50 for the set.', 'The price was twelve dollars and fifty cents for the set.'],
  [
    'They paid US$1,500.50 for the job.',
    'They paid one thousand five hundred US dollars and fifty cents for the job.'
  ],
  ['The sum fell to −$12.50 last winter.', 'The sum fell to minus twelve dollars and fifty cents last winter.'],
  [
    'The value was $3.1 million and 12.5%.',
    'The value was three point one million dollars and twelve point five percent.'
  ],
  [
    'The line is 2.5 km long and weighs 1 kg.',
    'The line is two point five kilometers long and weighs one kilogram.'
  ],
  [
    'They ate 1/2 of a pie and walked 3/4 of a mile.',
    'They ate one half of a pie and walked three quarters of a mile.'
  ],
  ['On 2024-02-29 we had an appointment.', 'On February twenty-ninth, twenty twenty-four we had an appointment.'],
  [
    'Keep 2023-02-29, 10/11/12, 1/0, 3.4.5 and $12,34,567.',
    'Keep 2023-02-29, 10/11/12, 1/0, 3.4.5 and $12,34,567.'
  ],
  [
    'They spent €1.234,56 on the repairs.',
    'They spent one thousand two hundred thirty-four euros and fifty-six cents on the repairs.'
  ],
  [
    'Elle a payé 12,50 € et $12.50.',
    'Elle a payé douze euros et cinquante centimes et douze dollars et cinquante cents.',
    'fr'
  ],
  [
    'Le prix est de 1 234,50 € et la taxe de 5 %.',
    'Le prix est de mille deux cent trente-quatre euros et cinquante centimes et la taxe de cinq pour cent.',
    'fr'
  ],
  [
    'Der Preis beträgt 1.234,56 € im Laden.',
    'Der Preis beträgt eintausendzweihundertvierunddreißig Euro und sechsundfünfzig Cent im Laden.',
    'de'
  ],
  [
    'El precio es de 12,50 € por ejemplar.',
    'El precio es de doce euros con cincuenta céntimos por ejemplar.',
    'es'
  ],
  ['The listed amount was $12.50 today.', 'The listed amount was twelve dollars and fifty cents today.', 'en'],
  ['The listed amount was $12.50 today.', 'The listed amount was douze dollars et cinquante cents today.', 'fr'],
  ['The listed amount was $12.50 today.', 'The listed amount was $12.50 today.', 'und'],
  ['The bill came to $.50 and 35¢ in change.', 'The bill came to fifty cents and thirty-five cents in change.'],
  [
    'She spent $3.5 MILLION in the 21ST century.',
    'She spent three point five million dollars in the twenty-first century.'
  ],
  [
    'They used 1 1/2 cups, then added .25 kg.',
    'They used one and one half cups, then added zero point two five kilograms.'
  ],
  ['Read Chapter X-rays and World War II today.', 'Read Chapter X-rays and World War two today.'],
  [
    'They spent CN¥120 in China and JP¥300 in Japan.',
    'They spent one hundred twenty yuan in China and three hundred yen in Japan.'
  ],
  [
    'They paid ¥100 in Shanghai and ¥300 in Tokyo.',
    'They paid one hundred yuan in Shanghai and three hundred yen in Tokyo.'
  ],
  ['It was $-15.50 after the refund.', 'It was minus fifteen dollars and fifty cents after the refund.'],
  [
    'The name was BrunchBot. They ate brunch at the motel.',
    'The name was BrunchBot. They ate brunch at the motel.'
  ]
];

async function run(dir) {
  const tts = new ChunkedTTS(dir, null);
  const registry = createEngineAdapterRegistry();
  for (const [input, expected, language = 'en', expectedRender = expected] of cases) {
    const chunks = await tts.planChunksWithMeta(input, 4000, 'legacy-v1', { language });
    const voice = 'en-US-AriaNeural';
    const rendered = chunks.map(
      chunk =>
        narrationRenderRecipe({
          adapter: registry.resolve(voice),
          text: chunk.text,
          narration: { ...chunk, prepared: true },
          voice,
          language,
          outputPath: 'probe.mp3'
        }).recipe.synthesis.text
    );
    const planned = compact(chunks.map(c => c.text).join(' '));
    check(
      language + ' ' + input.slice(0, 38),
      planned === expected && compact(rendered.join(' ')) === expectedRender,
      { planned, rendered, expected }
    );
  }
  for (const voice of ['en-US-AriaNeural', 'kokoro:af_heart', 'chatterbox:brick-scott', 'moss-nano:Junhao']) {
    const adapter = registry.resolve(voice);
    const input = 'MY story began at 9 AM. WHO DID IT? THE CIVIL WAR changed MY life.';
    const chunks = await tts.planChunksWithMeta(input, 4000, 'legacy-v1', { language: 'en' });
    const spoken = chunks.map(chunk => narrationRenderRecipe({
      adapter, voice, text: chunk.text, narration: { ...chunk, prepared: true }, outputPath: 'probe.mp3'
    }).recipe.synthesis.text).join(' ');
    check('short English words reach ' + adapter.id, compact(spoken) ===
      'My story began at 9 AM. Who Did It? The Civil War changed My life.', spoken);
  }
  const engineLimits = { minChars: 20, maxChars: 160 };
  tts.getActiveEngineLimits = () => engineLimits;
  for (const policy of ['legacy-v1', 'ramp-v1', 'hybrid-v1', 'paragraph-v1']) {
    const input = 'Elle a payé 12,50 € et $12.50. Une autre histoire se termine ici.\n\n'.repeat(8);
    const expected =
      'Elle a payé douze euros et cinquante centimes et douze dollars et cinquante cents. Une autre histoire se termine ici. '
        .repeat(8)
        .trim();
    const worker = await tts.planChunksWithMeta(input, 160, policy, { language: 'fr' });
    const local = planSplitChunks(input, 160, policy, engineLimits, { language: 'fr' });
    check(
      'worker parity and complete French speech under ' + policy,
      JSON.stringify(worker) === JSON.stringify(local) &&
        compact(worker.map(c => c.text).join(' ')) === expected &&
        worker.every(c => c.text.length <= 160)
    );
  }
  const source = path.join(dir, 'proof.pdf');
  const pages = [
    [
      'They agreed to re-',
      'sign the contract with both names.',
      'A well-',
      'known author met us.',
      'It was a copper-',
      'and iron-tipped spear.'
    ],
    ['The well-known author came again.', 'We need to re-sign the contract.', 'The application is complete.'],
    [
      'We saw a high-',
      'quality binding for sale.',
      'We checked an appli-',
      '  cation for an office at the harbor.',
      'The portmanteau was a new word.'
    ]
  ].map((lines, i) => [
    ...lines,
    ...Array.from(
      { length: 12 },
      (_, j) => 'A different passage on the ocean and the ships returning at dusk ' + i + ' ' + j + '.'
    )
  ]);
  await fs.writeFile(source, buildSimplePdf(pages));
  process.env.XANDRIO_PDF_OCR = 'false';
  const scratchRoot = path.join(dir, 'trial');
  const imported = await evaluateBakeoffVersion({
    versionRoot: root,
    scratchRoot,
    cases: [{ id: 'words', path: source, format: 'pdf' }],
    evaluateUx: async () => ({ skipped: true })
  });
  const saved = JSON.parse(await fs.readFile(path.join(scratchRoot, 'cache', 'bakeoff-1.xbook.json'), 'utf8'));
  const { chapters, sourceDocument } = saved;
  const before = JSON.stringify(saved);
  check('stored source is reversible', sourceDocument.pages[0].rawText?.includes('re-\n'), imported.cases[0]);
  const { bookReading } = require('../lib/book-vocabulary');
  Object.defineProperty(chapters, 'sourceDocument', { value: sourceDocument });
  const read = xs => xs.map((_, i) => bookReading(xs, i, 'en')).join(' ');
  const corrected = compact(read(chapters));
  check(
    'evidence resolves compounds, suspended hyphens and wrapped words',
    corrected.includes('re-sign the contract with both names') &&
      corrected.includes('A well-known author met us') &&
      corrected.includes('copper- and iron-tipped') &&
      corrected.includes('checked an application for'),
    corrected.slice(0, 190)
  );
  check(
    'an independent lexicon recovers a unique compound without another occurrence',
    corrected.includes('a high-quality binding')
  );
  // Opening an XBook also repairs whitespace after hyphens. Check the
  // actual reader path as well as the serialized import and reprocessing.
  const { createBookDocument } = require('../lib/book-document');
  const { createXBookStore } = require('../lib/xbook-store');
  const cacheDir = path.join(scratchRoot, 'cache');
  const store = createXBookStore({
    cacheDir,
    xbookVersion: 2,
    getFileIdentity: async filename => {
      const { size, mtimeMs } = await fs.stat(filename);
      return { size, mtimeMs };
    }
  });
  const document = createBookDocument({ getXBookStore: () => store });
  const opened = await document.getChaptersCached(path.join(cacheDir, 'bakeoff-1.xbook.json'));
  const loadedReading = compact(read(opened));
  check(
    'reading through the XBook cache resolves the same wrapped words',
    loadedReading === corrected,
    loadedReading.slice(-980, -775)
  );
  const rebuilt = await reprocessPdfSourceDocument(sourceDocument, { warn: false });
  check(
    'XBook and reconstructed reading agree',
    compact(read(rebuilt)) === corrected && JSON.stringify(saved) === before,
    {
      sourceHash: digest(await fs.readFile(source)),
      chapterHash: digest(normalizedNarrationText(chapters)),
      correctedHash: digest(corrected)
    }
  );
  const vocabulary = [
    { text: 'Northern Coast Research Institute (NCRI) began in spring.' },
    { text: 'NCRI welcomed the well-known author. The lecturer was called JOYCE.' }
  ];
  const learned = bookReading(vocabulary, 1, 'en');
  check(
    'local initialism is pronounced from its expansion',
    learned.includes('N C R I') && !bookReading([vocabulary[1]], 0, 'en').includes('N C R I')
  );
  const shortForms = [
    { text: 'Information Technology (IT) and National Art Trust (NAT).' },
    { text: 'IT and NAT worked together.' }
  ];
  check(
    'written short initialisms stay local to the book',
    bookReading(shortForms, 1, 'en') === 'I T and N A T worked together.' &&
      bookReading([shortForms[1]], 0, 'en') === shortForms[1].text
  );
  const library = [
    {
      title: 'I The Port',
      text: 'I The Port\n\nWe saw a BrunchBot and another BrunchBot. The price was €1.200,50.'
    },
    { title: 'II The Road', text: 'II The Road\n\nWe saw a BRUNCHBOT. The bill was €1.250,20.' },
    {
      title: 'III The Lake',
      text: 'III The Lake\n\nWe spent €2.000. The BRUNCHBOT arrived. The nurse changed an IV.'
    }
  ];
  const service = createPronunciationService({
    storeFile: path.join(dir, 'rules.json'),
    jsonStore: { load: async () => ({ global: [], books: {} }), update: async () => {} },
    loadBooks: async () => ({ example: { language: 'en' }, pdf: { language: 'en' } }),
    getChapters: async id => (id === 'example' ? library : chapters),
    splitIntoChunks: text => tts.planChunks(text)
  });
  tts.textTransform = ({ text, bookId, chapterIndex, language }) =>
    service.apply(text, bookId, { chapterIndex, language });
  const plans = () => {
    const { workerPlans, inProcessPlans } = ChunkedTTS.chunkPlanPoolStats();
    return workerPlans + inProcessPlans;
  };
  const workerBefore = plans();
  const pdfReadings = await Promise.all(
    chapters.map((chapter, chapterIndex) => service.apply(chapter.text, 'pdf', { chapterIndex, language: 'en' }))
  );
  check(
    'one shared plan preserves non-enumerable PDF evidence',
    compact(pdfReadings.join(' ')) === corrected && plans() === workerBefore + 1
  );
  const full = compact(
    (await tts.planChapterChunks('example', 2, library[2].text, 'en')).map(c => c.text).join(' ')
  );
  check(
    'book heading sequence, mixed-case terms and currency grouping reach narration',
    full === 'three The Lake We spent two thousand euros. The BrunchBot arrived. The nurse changed an IV.',
    full
  );
  const alone = compact(
    (await tts.planChapterChunks('other', 2, library[2].text, 'en')).map(c => c.text).join(' ')
  );
  check(
    'unrelated books do not inherit a pattern',
    alone.startsWith('III The Lake') && alone.includes('€2.000') && !alone.includes('BrunchBot'),
    alone
  );
  const manual = applyPronunciationRules(
    library[2].text,
    [{ source: 'BRUNCHBOT', replacement: 'Brunch robot', wholeWord: true, caseSensitive: true }],
    { chapters: library, chapterIndex: 2, language: 'en' }
  );
  check(
    'explicit rules win while independent book repairs survive',
    manual.includes('Brunch robot') && manual.startsWith('three The Lake'),
    manual
  );
  const override = applyPronunciationRules(learned, [
    { source: 'JOYCE', replacement: 'Joyss', wholeWord: true, caseSensitive: true }
  ]);
  check(
    'pronunciation repair and source integrity',
    override.includes('Joyss') && vocabulary[1].text.includes('JOYCE')
  );
}

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-words-'));
  try {
    await run(dir);
  } catch (error) {
    check('completed', false, error.stack);
  } finally {
    await ChunkedTTS.closeChunkPlanPool?.();
    await fs.rm(dir, { recursive: true, force: true });
    const out = path.join(root, 'output/playback-processing', 'narration-normalization-' + Date.now() + '.json');
    await fs.mkdir(path.dirname(out), { recursive: true });
    const failed = results.filter(r => !r.pass).length;
    await fs.writeFile(out, JSON.stringify({ passed: !failed, results }, null, 2) + '\n', { flag: 'wx' });
    console.log(out);
    console.log(results.length - failed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
  }
})();
