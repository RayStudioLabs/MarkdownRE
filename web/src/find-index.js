export const pageSize = 2048;

// Store a page of offsets near the requested anchor, plus the exact start
// of every Nth match. Restarting at a known match preserves global matching
// order, including zero-width matches. Thin the index on very dense input.
export class FindIndex {
  stride = pageSize;
  checkpoints = [];
  first = new Float64Array(pageSize * 2);
  pairs = this.first;
  base = 0;
  count = 0;
  index = -1;

  constructor(anchor, page) {
    this.anchor = anchor;
    this.page = page;
    if (page) {
      this.base = page.base;
      this.count = page.base - page.skip;
    }
  }

  record(start, end) {
    const i = this.count++;
    if (!this.page) {
      if (!(i % this.stride)) {
        this.checkpoints.push(start);
        if (this.checkpoints.length >= 65536) {
          this.checkpoints = this.checkpoints.filter((_, index) => !(index % 2));
          this.stride *= 2;
        }
      }
      if (this.index < 0) {
        if (i === this.base + pageSize) {
          this.base = i;
          if (this.pairs === this.first) this.pairs = new Float64Array(pageSize * 2);
        }
        if (start >= this.anchor) this.index = i;
      }
    }
    if (i >= this.base && i < this.base + pageSize) {
      const n = (i - this.base) * 2;
      this.pairs[n] = start;
      this.pairs[n + 1] = end;
    }
    return this.page && this.count === this.base + this.page.size;
  }

  result() {
    if (this.page) {
      if (this.count !== this.base + this.page.size) throw new Error('Stale page');
      return {base:this.base, pairs:this.pairs.subarray(0, this.page.size * 2)};
    }
    const {count, stride, index} = this;
    const base = index < 0 ? 0 : this.base;
    const pairs = (index < 0 ? this.first : this.pairs).subarray(0, (count - base) * 2);
    return {base, pairs, count, index:Math.max(0,index), stride, checkpoints:new Float64Array(this.checkpoints)};
  }
}

export function requestPage(index, {count, checkpoints, stride}) {
  const base = index - index % pageSize;
  const start = checkpoints[Math.floor(base / stride)];
  return {base, start, skip:base % stride, size:Math.min(count - base, pageSize)};
}
