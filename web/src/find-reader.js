export const blockSize = 65536;
const low = /[\uDC00-\uDFFF]/, high = /[\uD800-\uDBFF]/;

// Reads and writes suspend the operation. The next call to next() resumes
// exactly at the suspended instruction, so only one IPC request is in flight.
export class FindReader {
  pages = [];
  loads = 0;
  constructor(length, size = blockSize, offset = 0) {
    this.offset = offset;
    this.length = length;
    this.size = size;
  }

  *page(index) {
    if (index < 0 || index >= this.length) return null;
    for (let i = 0; i < this.pages.length; i++) {
      const page = this.pages[i];
      if (index >= page.start && index < page.end) {
        if (i) this.pages.unshift(...this.pages.splice(i, 1));
        return page;
      }
    }
    let nominal = Math.floor(index / this.size) * this.size;
    for (;;) {
      const end = Math.min(nominal + this.size, this.length);
      let start = this.pages.some(page => page.end === nominal - 1) ? nominal - 1 : nominal;
      let text = yield {type:'read', start:this.offset + start, length:end - start};
      if (text == null && start > 0 && start === nominal) {
        // Random access after an eviction can land on a low surrogate.
        // Retry one unit earlier only if that proves it is a pair.
        start--;
        text = yield {type:'read', start:this.offset + start, length:end - start};
        if (!text || !high.test(text[0]) || !low.test(text[1])) throw new Error('Invalid read');
      }
      if (!text || text.length < end - start - 1 || text.length > end - start ||
          (end === this.length && text.length !== end - start)) throw new Error('Invalid read');
      const page = {start, text, end:start + text.length};
      this.loads++;
      this.pages.unshift(page);
      if (this.pages.length > 5) this.pages.pop();
      if (index < page.end) return page;
      // The host shortened a page to keep the last scalar intact.
      nominal = end;
    }
  }

  *character(position, direction = 1) {
    const page = yield* this.page(direction === 1 ? position : position - 1);
    if (!page) return '';
    const i = position - page.start, text = page.text;
    if (direction === 1) return high.test(text[i]) ? text.slice(i, i + 2) : text[i];
    return low.test(text[i - 1]) ? text.slice(i - 2, i) : text[i - 1];
  }

  *window(start, end) {
    start = Math.max(0, start);
    end = Math.min(end, this.length);
    let text = '';
    for (let pos = start; pos < end;) {
      const page = yield* this.page(pos);
      if (pos === start && low.test(page.text[pos - page.start])) start = --pos;
      if (end < page.end && low.test(page.text[end - page.start])) end++;
      text += page.text.slice(pos - page.start, end - page.start);
      pos = page.end;
    }
    return {start, end, text};
  }
}

// The limit applies to the actual text sent, including expansions of $& and
// $1. Keep a trailing CR or high surrogate across token and block boundaries.
export class FindWriter {
  parts = [];
  length = 0;
  lastFlush = 0;
  constructor(reader) { this.reader = reader; }

  *flush(final) {
    let text = this.parts.join('');
    this.lastFlush = this.reader.loads;
    this.parts = [];
    this.length = 0;
    if (!final && (text.endsWith('\r') || high.test(text.at(-1)))) {
      this.parts.push(text.at(-1));
      this.length = 1;
      text = text.slice(0,-1);
    }
    if (text) yield {type:'write', text:text.replace(/\r\n?/g, '\n')};
  }

  *append(text) {
    for (let i = 0; i < text.length;) {
      const size = Math.min(blockSize - this.length, text.length - i);
      this.parts.push(text.slice(i, i + size));
      this.length += size;
      i += size;
      // Release slices of old input pages even when a replacement emits only
      // a few characters per page. Dense output still fills each IPC chunk.
      if (this.length === blockSize || this.reader.loads - this.lastFlush > 8) yield* this.flush(false);
      else if (this.parts.length >= 8192) this.parts = [this.parts.join('')];
    }
  }

  *copy(start, end) {
    while (start < end) {
      const page = yield* this.reader.page(start);
      yield* this.append(page.text.slice(start - page.start, end - page.start));
      start = page.end;
    }
  }
}
