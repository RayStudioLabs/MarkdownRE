import {scanFence} from './markdown-blocks.js';

// Keep only fence transitions. A window in the middle of a fenced literal
// must inherit its opening delimiter even if it is thousands of rows away.
const possibleMarker = /[`~$]/;
const maxPrefix = 8192;

export class FenceIndex {
  ranges = [];
  through = 0;
  carry = '';
  possible = false;

  at(line) {
    let lo = 0, hi = this.ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ranges[mid].start > line) hi = mid;
      else lo = mid + 1;
    }
    return this.ranges[lo-1];
  }
  known(line) { return !this.possible || line <= this.through; }
  before(line) {
    const range = this.at(line-1);
    return range && range.end > line ? range.marker : null;
  }
  append(line) {
    const last = this.ranges.at(-1);
    const open = last?.end === Infinity ? last.marker : null;
    const marker = scanFence(line, open);
    if (marker !== open) {
      if (open) {
        last.implicit = !marker?.closed;
        last.end = this.through + (last.implicit ? 0 : 1);
      }
      if (marker && !marker.closed) this.ranges.push({start:this.through, end:Infinity, marker});
    }
    this.through++;
  }
  scan(text, final) {
    this.possible ||= possibleMarker.test(text);
    let start = 0;
    for (;;) {
      const end = text.indexOf('\n', start);
      const part = text.slice(start, Math.min(end < 0 ? text.length : end, start + maxPrefix));
      if (end < 0 && !final) {
        // A small substring must not pin the entire disk read.
        this.carry = (this.carry + part).slice(0,maxPrefix).split('').join('');
        return;
      }
      this.append(this.carry + part);
      this.carry = '';
      if (end < 0) return;
      start = end + 1;
    }
  }
  unchanged(line, text) {
    if (text) this.possible ||= possibleMarker.test(text);
    if (text == null || /`{3}|~{3}|\$\$|\n/.test(text)) return false;
    const range = this.at(line);
    if (!range || line > range.end) return true;
    if (line === range.end) return !range.implicit;
    return line > range.start && line + 1 < range.end && !range.marker.indent && !range.marker.quote;
  }
  invalidate(line, inserted = '') {
    this.possible ||= possibleMarker.test(inserted);
    this.carry = '';
    if (line >= this.through) return;
    this.through = line;
    while (this.ranges.at(-1)?.start >= line) this.ranges.pop();
    const last = this.ranges.at(-1);
    if (last && (last.end > line || (last.end === line && last.implicit))) last.end = Infinity;
  }
}
