// Monaco edits one bounded window. For exceptionally long source lines we
// add visual continuations. These separators never enter the backing store.
export const rowWidth = 16384;
export const windowUnits = 128 * 1024;
export const windowRows = 1024;

function countBefore(array, value) {
  let lo = 0, hi = array.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (array[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
export class EditorRows {
  constructor(book) {
    this.book = book;
    this.cuts = [];
    this.extra = [];
    const {breaks, lines} = book;
    const hasLong = breaks.maxGap > rowWidth || book.tail - (breaks.values[breaks.size-1] ?? -1) - 1 > rowWidth;
    // The only lines whose length can grow beyond the longest physical
    // line are those straddling edits. Normal typing touches just these.
    const split = line => {
      const end = book.lineEnd(line);
      for (let i = book.offsetAt(line) + rowWidth; i < end; i += rowWidth) {
        this.cuts.push(i);
        this.extra.push(line + this.cuts.length);
      }
    };
    if (hasLong) {
      for (let i = 0; i < lines; i++) split(i);
    } else {
      let previous = -1;
      for (const run of book.runs) {
        const line = run.next;
        if (line !== previous) split(line);
        previous = line;
      }
    }
    this.count = lines + this.cuts.length;
  }
  line(row) { return row - countBefore(this.extra, row + 1); }
  row(offset) { return this.book.lineAt(offset) + countBefore(this.cuts, offset + 1); }
  continuation(row) { return this.extra[countBefore(this.extra, row)] === row; }
  start(row) {
    const i = countBefore(this.extra, row);
    return this.extra[i] === row ? this.cuts[i] : this.book.offsetAt(row - i);
  }
  end(row) {
    return row + 1 >= this.count ? this.book.length : this.start(row+1) - (this.continuation(row+1) ? 0 : 1);
  }
  plan(row) {
    row = Math.min(this.count - 1, Math.max(0, row));
    let first = row, last = row;
    while (last - first + 1 < windowRows) {
      const before = first, after = last;
      if (first && this.end(last) - this.start(first-1) < windowUnits - 2) first--;
      if (last - first + 1 < windowRows && last + 1 < this.count &&
          this.end(last+1) - this.start(first) < windowUnits - 2) last++;
      if (before === first && after === last) break;
    }
    return {first, last, start:this.start(first), end:this.end(last)};
  }
  async read(source, area) {
    let {start, end} = area;
    if (start === end) return '';
    try {
      return await source.read(start, end - start);
    } catch (error) {
      // A projected start may be the low surrogate of a pair. The host
      // rejects such offsets. Retry with the entire scalar included.
      if (!start || !this.continuation(area.first)) throw error;
      const result = await source.read(start - 1, end - start + 1);
      area.start--;
      return result;
    }
  }
  project(area, raw) {
    const {start, first, last} = area;
    const cuts = [];
    for (let i = countBefore(this.extra, first + 1); i < this.extra.length && this.extra[i] <= last; i++) {
      let pos = this.cuts[i] - start;
      if (/[\uDC00-\uDFFF]/.test(raw[pos])) pos--;
      cuts.push(pos);
    }
    return new EditorWindow(first, last, start, raw, cuts);
  }
}

export class EditorWindow {
  constructor(first, last, start, raw, cuts = []) {
    Object.assign(this, {first, last, start, end:start+raw.length, cuts});
    this.separators = cuts.map((offset, i) => offset + i);
    let pos = 0;
    const parts = [];
    for (const next of cuts) {
      parts.push(raw.slice(pos, next), '\n');
      pos = next;
    }
    this.text = parts.length ? parts.join('') + raw.slice(pos) : raw;
  }
  local(global) {
    const offset = Math.max(0, Math.min(global, this.end) - this.start);
    return offset + countBefore(this.cuts, offset + 1);
  }
  global(local) { return this.start + local - countBefore(this.separators, local); }
  covers(start, end = start) { return this.start <= start && end <= this.end; }
}
