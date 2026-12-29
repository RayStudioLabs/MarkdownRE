import {FindReader, FindWriter} from './find-reader.js';
import {FindIndex} from './find-index.js';
import {analyze} from './find-pattern.js';
import {streamingMatcher} from './find-regex.js';
import {replacementParts, scalarMatches} from './find-replace.js';

function* native(pattern, window, pos, through, emit) {
  let resume = through + 1;
  for (const match of scalarMatches(window.text, pattern, pos - window.start)) {
    const start = window.start + match.index;
    if (start > through) break;
    const end = start + match[0].length;
    if (yield* emit(start, end, match)) return Infinity;
    if (end > resume) resume = end;
  }
  return resume;
}

function* scan(reader, pattern, width, pos, limit, emit) {
  const {length,size} = reader;
  if (length <= size) return yield* native(pattern, yield* reader.window(0,length), pos, limit, emit);
  const plan = analyze(pattern, width, size);
  let fallback;
  while (pos <= limit) {
    if (plan.context <= size) {
      // Accept only starts whose entire inspection radius is present. Keep
      // consumed text past the boundary out of the next global search.
      let stop = Math.min(length, pos + size);
      const window = yield* reader.window(pos - plan.context, stop + plan.context);
      if (/[\uDC00-\uDFFF]/.test(window.text[stop - window.start])) stop++;
      const through = Math.min(limit, stop === length ? stop : stop - 1);
      pos = yield* native(pattern, window, pos, through, emit);
      continue;
    }
    let through = limit;
    if (plan.lineSafe) {
      // No atom, including those in assertions, can consume LF. For /m the
      // ends of complete lines therefore provide the exact same context.
      const window = yield* reader.window(pos - size, pos + size);
      const left = pos === window.start ? -1 : window.text.lastIndexOf('\n', pos - window.start - 1);
      const right = window.end === length ? window.text.length : window.text.lastIndexOf('\n');
      if ((left >= 0 || !window.start) && right >= pos - window.start) {
        const start = window.start + left + 1, text = window.text.slice(left + 1, right);
        pos = yield* native(pattern, {start,text}, pos, Math.min(limit,window.start + right), emit);
        continue;
      }
      if (window.end < length) through = Math.min(limit,window.end - 1);
    }
    fallback ||= streamingMatcher(reader, plan);
    pos = yield* fallback(pos, through, emit);
  }
}

// Yields only bounded read/write messages. A replacement never accumulates
// the input, output or a per-match edit list. All offsets are logical UTF-16.
export function* createFindOperation({length, pattern, width, anchor = 0, page, replacement, blocks}, blockSize) {
  const reader = new FindReader(length, blockSize);
  // The rendered preview of a small file searches visible blocks separately,
  // preserving anchors and matches that span inline formatting. Neighboring
  // blocks may share a zero-width offset, so resume by ordinal in this mode.
  if (blocks && page) page = {...page, skip:page.base};
  const index = !replacement && new FindIndex(anchor, page);
  if (blocks) {
    function* record(start, end) { return index.record(start, end); }
    for (const [start, size] of blocks) {
      if (size <= reader.size) {
        const window = yield* reader.window(start, start + size);
        if ((yield* native(pattern, window, start, start + size, record)) === Infinity) break;
      } else {
        const section = new FindReader(size, reader.size, start);
        let complete = false;
        yield* scan(section, pattern, width, 0, size, function* (a, b) {
          complete = index.record(start + a, start + b);
          return complete;
        });
        if (complete) break;
      }
    }
    return index.result();
  }
  const writer = replacement && new FindWriter(reader);
  const parts = replacement && replacementParts(replacement.template, replacement.regex);
  const hit = replacement?.hit;
  let copied = 0, found = false;

  function* emit(start, end, match) {
    if (index) return index.record(start, end);
    if (hit && (hit.start !== start || hit.end !== end)) throw new Error('Stale match');
    if (!hit && start > copied) yield* writer.copy(copied, start);
    for (const part of parts(match)) {
      if (typeof part === 'string') yield* writer.append(part);
      else yield* writer.copy(...part);
    }
    found = true;
    copied = end;
    return !!hit;
  }

  yield* scan(reader, pattern, width, hit?.start ?? page?.start ?? 0, hit?.start ?? length, emit);
  if (index) return index.result();
  if (hit && !found) throw new Error('Stale match');
  if (!hit && copied < length) yield* writer.copy(copied, length);
  yield* writer.flush(true);
  return {};
}
