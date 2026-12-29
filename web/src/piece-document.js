import {FenceIndex} from './fence-index.js';

// A very long source line spans several editor rows, without extra LFs on disk.
export const rowWidth = 1024;

// The file is an append-only UTF-16 log. Logical text and undo states contain
// only (physical start, length) pairs. Adjacent typing coalesces into one run.
function pushPair(pieces, start, size) {
  if (!size) return;
  const last = pieces.length - 2;
  if (last >= 0 && pieces[last] + pieces[last+1] === start) pieces[last+1] += size;
  else pieces.push(start, size);
}

function lowerBound(length, predicate) {
  let low = 0, high = length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (predicate(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// Store LF positions once in physical order. Growth adds one 64 KiB
// page at a time. Cancelling a large transfer drops its extra pages.
const offsetsPerPage = 16384;
class Newlines {
  pages = [];
  size = 0;
  longLines = [];

  at(i) { return this.pages[Math.floor(i / offsetsPerPage)][i % offsetsPerPage]; }
  add(position) {
    const index = Math.floor(this.size / offsetsPerPage);
    let page = this.pages[index];
    if (!page || (position > 0xffffffff && page.BYTES_PER_ELEMENT === 4)) {
      const Type = position > 0xffffffff ? Float64Array : Uint32Array;
      const next = new Type(offsetsPerPage);
      if (page) next.set(page);
      page = this.pages[index] = next;
    }
    if (position - (this.size ? this.at(this.size - 1) : -1) - 1 > rowWidth) this.longLines.push(this.size);
    page[this.size++ % offsetsPerPage] = position;
  }
  truncate(size, longCount) {
    this.pages.length = Math.ceil(size / offsetsPerPage);
    this.size = size;
    this.longLines.length = longCount;
  }
  scan(text, start) {
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) this.add(start + i);
  }
  before(offset) { return lowerBound(this.size, i => this.at(i) >= offset); }
}

// All rows here are zero based. An empty document still has an editable row.
// A fresh bridge normally starts with one contiguous range. A restored view
// can supply a previous manifest whose physical order differs from its text.
export class PieceDocument {
  constructor({length, pieces, tail = length, version = 0}) {
    this.pieces = pieces || (length ? [0, length] : []);
    this.tail = tail;
    this.length = length;
    this.version = version;
    this.breaks = new Newlines();
    this.fences = new FenceIndex();
    this.scanned = 0;
    this.undo = [];
    this.redo = [];
    this.historyCost = 0;
    this.reindex();
  }
  get ready() { return this.scanned === this.length; }
  scan(text, start) {
    if (start !== this.scanned || start + text.length > this.length) throw new RangeError('Invalid index range');
    if (this.pieces.length === 2) this.breaks.scan(text, this.pieces[0] + start);
    else {
      // Restoring a previously edited file can visit a physical range more
      // than once, or in reverse order. Sort only its piece descriptors and
      // index each physical LF once, even for overlapping multi-cursor data.
      if (!this.restore) {
        const order = this.runs.slice().sort((a,b) => a.from - b.from);
        let through = 0;
        for (const run of order) {
          run.uniqueFrom = Math.max(through, run.from);
          through = Math.max(through, run.from + run.end - run.start);
        }
        this.restore = {order, pending:new Newlines()};
      }
      const {pending} = this.restore;
      let index = this.runAt(start);
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
        while (this.runs[index].end <= start + i) index++;
        const run = this.runs[index];
        const position = run.from + start + i - run.start;
        if (position < run.uniqueFrom) continue;
        run.firstLF ??= pending.size;
        pending.add(position);
        run.endLF = pending.size;
      }
    }
    this.scanned += text.length;
    this.fences.scan(text, this.ready);
    if (this.ready) {
      if (this.restore) {
        const {order, pending} = this.restore;
        for (const run of order) {
          if (run.firstLF == null) continue;
          for (let i = run.firstLF; i < run.endLF; i++) this.breaks.add(pending.at(i));
        }
        this.restore = null;
      }
      this.reindex();
    }
  }
  reindex() {
    this.runs = [];
    let start = 0, line = 0;
    for (let i = 0; i < this.pieces.length; i += 2) {
      const from = this.pieces[i], size = this.pieces[i + 1];
      const base = this.breaks.before(from);
      const count = this.breaks.before(from + size) - base;
      this.runs.push({from, start, end:start + size, base, line, next:line + count});
      start += size;
      line += count;
    }
    this.lines = line + 1;
    if (start !== this.length) throw new RangeError('Invalid piece table length');
  }
  runAt(offset) {
    return lowerBound(this.runs.length, i => this.runs[i].end > offset);
  }
  lineAt(offset) {
    if (offset <= 0) return 0;
    if (offset >= this.length) return this.lines - 1;
    const run = this.runs[this.runAt(offset)];
    return run.line + this.breaks.before(run.from + offset - run.start) - run.base;
  }
  offsetAt(line) {
    if (line <= 0) return 0;
    if (line >= this.lines) return this.length;
    const run = this.runs[lowerBound(this.runs.length, i => this.runs[i].next >= line)];
    return this.breaks.at(run.base + line - run.line - 1) - run.from + run.start + 1;
  }
  lineEnd(line) {
    return line + 1 >= this.lines ? this.length : this.offsetAt(line + 1) - 1;
  }
  appendRange(pieces, start, end) {
    let index = this.runAt(start);
    while (start < end) {
      const run = this.runs[index++];
      const stop = Math.min(end, run.end);
      pushPair(pieces, run.from + start - run.start, stop - start);
      start = stop;
    }
  }
  state(cursor) {
    return {pieces:this.pieces, length:this.length, cursor};
  }
  install(next, append = '', stagedLength = 0) {
    const tail = this.tail;
    if (append) this.breaks.scan(append, tail);
    this.tail += append.length + stagedLength;
    this.pieces = next.pieces;
    this.scanned = this.length = next.length;
    this.version++;
    this.reindex();
    return {version:this.version, tail, append, pieces:this.pieces, length:this.length};
  }
  // Positions for the uncommitted suffix are appended directly to the line
  // index. No current piece can reference them, and abort is just a rewind.
  // A multi-cursor paste shares the suffix or refers to individual input rows.
  stage(changes) {
    if (!this.ready || !changes.length) throw new Error('Document index not ready');
    const first = changes.at(-1);
    let cursor = 0;
    for (let i = changes.length - 1; i >= 0; i--) {
      const {rangeOffset:start, rangeLength:size} = changes[i];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start < cursor || size < 0 ||
          start + size > this.length) throw new RangeError('Invalid edit');
      cursor = start + size;
    }
    const entire = changes.length === 1 && !first.rangeOffset && first.rangeLength === this.length;
    const fences = entire ? new FenceIndex() : null;
    const {breaks, tail, version} = this;
    const base = breaks.size, long = breaks.longLines.length;
    let length = 0, possible = false, finished = false;
    const check = () => {
      if (finished || version !== this.version) throw new Error('Stale edit');
    };
    return {
      get length() { return length; },
      append: text => {
        check();
        breaks.scan(text, tail + length);
        length += text.length;
        if (entire) fences.scan(text, false);
        else possible ||= /[\x60~$]/.test(text);
      },
      abort: () => {
        if (finished || version !== this.version) return;
        finished = true;
        breaks.truncate(base, long);
      },
      commit: () => {
        check();
        const count = breaks.size - base;
        const trailing = count && breaks.at(breaks.size - 1) === tail + length - 1;
        const spread = changes.length > 1 && count + (trailing ? 0 : 1) === changes.length;
        const pieces = [];
        let from = 0, delta = 0, after;
        for (let i = changes.length - 1; i >= 0; i--) {
          const {rangeOffset:start, rangeLength:size, index = changes.length - 1 - i} = changes[i];
          const a = spread && index ? breaks.at(base + index - 1) + 1 : tail;
          const b = spread && index < count ? breaks.at(base + index) : tail + length;
          this.appendRange(pieces, from, start);
          pushPair(pieces, a, b - a);
          from = start + size;
          delta += b - a - size;
          after ??= start + (b - a);
        }
        this.appendRange(pieces, from, this.length);
        const line = this.lineAt(first.rangeOffset);
        if (entire) {
          fences.scan('', true);
          // Undo may restore delimiters from the previous version.
          fences.possible ||= this.fences.possible;
          this.fences = fences;
        } else {
          this.fences.invalidate(line);
          this.fences.possible ||= possible;
        }
        const next = {pieces, length:this.length + delta, cursor:after};
        this.record(next, line, first.rangeOffset + first.rangeLength, null);
        finished = true;
        return {change:this.install(next, '', length), cursor:after};
      }
    };
  }
  // Changes use the same pre-edit coordinates, in descending order, including
  // multiple insertions at one offset. Serialize only newly inserted units.
  change(changes, {group = false, now = Date.now(), before, after, lineText} = {}) {
    if (!this.ready || !changes.length) throw new Error('Document index not ready');
    const pieces = [], parts = [];
    const shared = changes.length > 1 && changes[0].text?.length > 0 &&
      changes.every(edit => edit.text === changes[0].text);
    let cursor = 0, added = 0, delta = 0;
    for (let i = changes.length - 1; i >= 0; i--) {
      const {rangeOffset:start, rangeLength:size, text} = changes[i];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start < cursor || size < 0 ||
          start + size > this.length || typeof text !== 'string' || text.includes('\r')) throw new RangeError('Invalid edit');
      this.appendRange(pieces, cursor, start);
      pushPair(pieces, shared ? this.tail : this.tail + added, text.length);
      if (!shared || !parts.length) {
        parts.push(text);
        added += text.length;
      }
      delta += text.length - size;
      cursor = start + size;
    }
    this.appendRange(pieces, cursor, this.length);
    const first = changes.at(-1);
    before ??= first.rangeOffset + first.rangeLength;
    after ??= first.rangeOffset + first.text.length;
    const next = {pieces, length:this.length + delta, cursor:after};
    const line = this.lineAt(first.rangeOffset);
    const append = parts.join('');
    const stable = changes.length === 1 && this.lineAt(first.rangeOffset + first.rangeLength) === line &&
      this.fences.unchanged(line, lineText);
    if (!stable) {
      this.fences.invalidate(line, append);
      if (!first.rangeOffset && first.rangeLength === this.length && changes.length === 1)
        this.fences.scan(append, true);
    }
    const kind = group === 'composition' ? group : group && changes.length === 1 && !first.text.includes('\n') &&
      (added > 0 && added <= 4 ? 'type' : !added && first.rangeLength <= 2 ? 'erase' : null);
    this.record(next, line, before, kind, now, first.rangeLength);
    return this.install(next, append);
  }
  record(next, line, before, kind, now, removed) {
    const previous = this.undo.at(-1);
    // The first keystroke may replace a selection. Start a new group there,
    // then keep adjacent keys (or updates of the same IME composition) in it.
    const merged = kind && this.typing?.kind === kind && (kind === 'composition' ||
      (now - this.typing.time < 750 && previous?.after.cursor === before &&
        (kind !== 'type' || !removed)));
    if (merged) {
      this.historyCost -= previous.cost;
      previous.after = next;
      previous.line = Math.min(previous.line, line);
      previous.cost = previous.before.pieces.length + next.pieces.length;
    } else {
      this.undo.push({before:this.state(before), after:next, line, cost:this.pieces.length + next.pieces.length});
    }
    this.historyCost += this.undo.at(-1).cost;
    this.typing = kind ? {time:now, kind} : null;
    this.redo.length = 0;
    // Keep full document text out of history, even for select-all and paste.
    while (this.undo.length > 1 && (this.historyCost > 500000 || this.undo.length > 1000)) {
      this.historyCost -= this.undo.shift().cost;
    }
  }
  history(direction) {
    const undo = direction === 'undo';
    const transaction = (undo ? this.undo : this.redo).pop();
    if (!transaction) return;
    this.typing = null;
    this.historyCost += (undo ? -1 : 1) * transaction.cost;
    (undo ? this.redo : this.undo).push(transaction);
    const next = undo ? transaction.before : transaction.after;
    this.fences.invalidate(transaction.line);
    return {change:this.install(next), cursor:next.cursor};
  }
}
