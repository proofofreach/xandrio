// Gutenberg places notes between paragraphs, sometimes followed immediately
// by more prose. Nested editorial brackets are part of the note too.
function noteEnd(text, start, limit) {
  let depth = 1;
  for (let i = start; i < limit; i++) {
    if (text[i] === '[') depth++;
    if (text[i] === ']' && --depth === 0) return i + 1;
  }
  return null;
}

// Work within batches: each note may only refer to preceding prose, never
// through the previous batch. In densely annotated chapters, the surrounding
// sequence resolves mid-clause calls that punctuation alone cannot identify.
function withoutInlineNotes(text) {
  const headers = [...text.matchAll(/^[ \t]*(\d{1,5}[a-z]?)\]? +\( *return *\)\s*\[/gim)];
  if (!headers.length) return text;
  const notes = [];
  const cuts = [];
  let cursor = 0;
  let batchStart = 0;
  let candidates = new Map();
  for (const [index, header] of headers.entries()) {
    const end = noteEnd(text, header.index + header[0].length, headers[index + 1]?.index ?? text.length);
    if (!end) continue;
    const prose = text.slice(cursor, header.index);
    if (prose.trim()) {
      batchStart = header.index;
      candidates = new Map();
      for (const token of prose.matchAll(/(?<=[\p{L}.,;:!?”’")\d]) +(\d{1,5}[a-z]?)(?=\s|—|$)|(?<=\p{L}[.!?])(\d{1,5})(?=\s|$)/gu)) {
        const key = token[1] || token[2];
        const start = cursor + token.index;
        const stop = start + token[0].length;
        const punctuation = text[start - 1];
        const after = text.slice(stop, header.index).trimStart();
        const strong = /[.,;:!?”’")]/.test(punctuation) && (!after || /^[\p{Lu}“‘"—]/u.test(after) ||
          (/[,;:)]/.test(punctuation) && /^(?:and|or|but|nor|the|that|which|who|when|while|too|was|were|he|she|it|they|we|his|her|their|this|as|in|on|by|with|from|of|to|for)\b/.test(after)));
        const hits = candidates.get(key) || [];
        hits.push({ start, end: stop, strong });
        candidates.set(key, hits);
      }
    }
    const label = header[1].toLowerCase();
    const hits = candidates.get(label) || candidates.get(label + 'a');
    const anchors = hits?.filter(hit => hit.strong);
    notes.push({ batchStart, hits, call: anchors?.length === 1 ? anchors[0] : null });
    cuts.push({ start: header.index, end });
    cursor = end;
  }
  const anchors = notes.filter(note => note.call);
  if (notes.length >= 5 && anchors.length >= notes.length * 0.4 &&
      anchors.every((note, i) => !i || note.call.start > anchors[i - 1].call.start)) {
    let left = 0;
    let next = 0;
    for (const note of notes) {
      if (note.call) {
        next++;
      } else {
        const right = Math.min(note.batchStart, anchors[next]?.call.start ?? text.length);
        const hits = note.hits?.filter(hit => hit.start >= left && hit.end <= right);
        if (hits?.length === 1) note.call = hits[0];
      }
      if (note.call) left = note.call.end;
    }
  }
  for (const note of notes) if (note.call) cuts.push(note.call);
  const result = [];
  cursor = 0;
  for (const cut of cuts.sort((a, b) => a.start - b.start)) {
    if (cut.start < cursor) continue;
    result.push(text.slice(cursor, cut.start));
    cursor = cut.end;
  }
  return result.join('') + text.slice(cursor);
}

function removeNarrationNotes(text) {
  const prose = withoutInlineNotes(String(text || ''));
  // An attached, ascending series with punctuation evidence is different
  // from a vector, a court pinpoint, or an isolated array index.
  const attached = /(?<=[\p{L}.,;!?”’\]])\[([1-9]\d{0,2})\](?=\s|\[|$)/gu;
  const refs = [...prose.matchAll(attached)];
  const series = refs.length >= 3 && refs.every((ref, i) => !i || +ref[1] === +refs[i - 1][1] + 1) &&
    refs.filter(ref => /[.,;!?”’]/.test(prose[ref.index - 1])).length >= 2;
  if (series) return prose.replace(attached, '');
  return prose.replace(/([.!?])(?:\[[1-9]\d{0,2}(?: *[,;–-] *[1-9]\d{0,2})*\])+(?=\s+[\p{Lu}“‘"]|\s*$)/gu, '$1');
}

module.exports = { removeNarrationNotes };
