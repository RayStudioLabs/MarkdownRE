import {applyPagePatch, atOrBefore} from './preview-index.js';
import {indexPreview, visibleOffsets} from './find-preview.js';
import {localImageURL} from './image-path.js';

export function setPreviewHTML(element, result, base) {
  const template = document.createElement('template');
  template.innerHTML = result.html;
  for (const image of template.content.querySelectorAll('img[src]')) {
    const src = image.getAttribute('src');
    if (src) image.setAttribute('src', localImageURL(base, src));
    image.referrerPolicy = 'no-referrer';
  }
  if (result.lineShift) {
    for (const block of template.content.querySelectorAll('[data-source-line]')) {
      block.dataset.sourceLine = Number(block.dataset.sourceLine) + result.lineShift;
    }
  }
  element.replaceChildren(template.content);
}

const firstLine = page => page.line;
const firstOffset = page => page.from;
const estimate = page => Math.max(32, (page.last - page.line + 1) * 20, (page.to - page.from) / 5);

// Two spacers represent all offscreen pages. Incoming edits replace only
// the current window. Previous height measurements keep the viewport stable.
export class PreviewPages {
  constructor(element, request, onPage) {
    this.element = element;
    this.request = request;
    this.onPage = onPage;
    this.nodes = new Map();
    this.above = document.createElement('div');
    this.below = document.createElement('div');
    this.frame = 0;
    this.schedule = () => {
      if (document.hidden) { this.update(); return; }
      if (!this.frame) this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.update();
      });
    };
    this.observer = new ResizeObserver(this.schedule);
    this.observer.observe(element);
    element.addEventListener('scroll', this.schedule, {passive:true});
    element.classList.add('paged');
    element.replaceChildren(this.above, this.below);
  }
  dispose() {
    this.element.removeEventListener('scroll', this.schedule);
    this.element.classList.remove('paged');
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.nodes.clear();
    this.element.replaceChildren();
  }
  setIndex(pages, headings) {
    const old = this.pages;
    const heights = this.heights;
    this.pages = pages;
    this.headings = headings;
    this.heights = pages.map((p, i) => old?.[i]?.line === p.line && old[i].last === p.last ? heights[i] : estimate(p));
    this.positions = new Float64Array(pages.length + 1);
    this.measure();
    for (const node of this.nodes.values()) {
      node.ready = false;
      node.spans = node.domIndex = null;
    }
    this.pendingLine = null;
    this.update();
  }
  patch(change) {
    applyPagePatch(this, change);
    for (const [number, node] of this.nodes) {
      if (number === change.number) {
        node.ready = false;
        node.spans = node.domIndex = null;
      } else if (number > change.number && node.ready) node.offset += change.delta;
    }
    this.update();
  }
  measure() {
    for (let i = 0; i < this.heights.length; i++) this.positions[i+1] = this.positions[i] + this.heights[i];
  }
  offset() {
    return this.above.getBoundingClientRect().top - this.element.getBoundingClientRect().top + this.element.scrollTop;
  }
  numberAt(scroll) {
    return Math.min(this.pages.length - 1, atOrBefore(this.positions, scroll));
  }
  currentLine() {
    const y = Math.max(0, this.element.scrollTop + 36 - this.offset());
    const n = this.numberAt(y), page = this.pages[n];
    return Math.min(page.last, page.line + Math.floor((y - this.positions[n]) / this.heights[n] * (page.last - page.line + 1)));
  }
  atEnd() {
    const el = this.element;
    return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  }
  update(keepBottom = false) {
    const el = this.element;
    if (!this.pages?.length || !el.clientHeight) return;
    const padding = this.offset(), y = Math.max(0, el.scrollTop - padding);
    const atEnd = keepBottom || this.atEnd() ||
      (el.scrollTop > 0 && el.scrollTop + el.clientHeight >= this.positions[this.pages.length] + padding - 1);
    const anchor = this.numberAt(y);
    const within = (y - this.positions[anchor]) / this.heights[anchor];
    let changed = false;
    for (const [n, node] of this.nodes) {
      if (!node.ready || n >= this.pages.length) continue;
      const height = Math.max(1, node.el.getBoundingClientRect().height);
      if (Math.abs(this.heights[n] - height) > 0.5) {
        this.heights[n] = height;
        changed = true;
      }
    }
    if (changed) this.measure();

    const top = changed && el.scrollTop > padding ? this.positions[anchor] + within * this.heights[anchor] : y;
    const first = Math.max(0, this.numberAt(top) - 1);
    const last = Math.min(this.pages.length - 1, this.numberAt(top + el.clientHeight) + 1);
    for (const [n, node] of this.nodes) {
      if (n >= first && n <= last) continue;
      this.observer.unobserve(node.el);
      node.el.remove();
      this.nodes.delete(n);
    }
    this.above.style.height = this.positions[first] + 'px';
    this.below.style.height = (this.positions[this.pages.length] - this.positions[last + 1]) + 'px';
    let next = this.below;
    for (let n = last; n >= first; n--) {
      let node = this.nodes.get(n);
      if (!node) {
        const section = document.createElement('div');
        section.className = 'preview-page';
        section.dataset.page = n;
        section.style.height = this.heights[n] + 'px';
        el.insertBefore(section, next);
        this.observer.observe(section);
        node = {el:section, ready:false};
        this.nodes.set(n, node);
      }
      next = node.el;
    }
    if (changed && atEnd) el.scrollTop = el.scrollHeight;
    else if (changed && el.scrollTop > padding) el.scrollTop = top + padding;

    // Only one parse can be outstanding. Skipped pages from a fast scrollbar
    // drag never form a queue in front of the newly visible page.
    const center = this.numberAt(top + el.clientHeight / 2);
    const needed = [...this.nodes].filter(([, node]) => !node.ready)
      .sort(([a], [b]) => Math.abs(a - center) - Math.abs(b - center));
    if (needed.length) this.request(needed[0][0]);
    else el.removeAttribute('aria-busy');
  }
  loaded(n, result, base) {
    // Replacing an estimated spacer with taller real content changes
    // scrollHeight synchronously. Remember the reader's intent first.
    const keepBottom = this.atEnd();
    const node = this.nodes.get(n);
    if (node) {
      node.el.style.height = '';
      if (result.plain != null) {
        const literal = document.createElement('pre');
        literal.className = 'preview-literal';
        literal.textContent = result.plain;
        node.el.replaceChildren(literal);
      } else {
        setPreviewHTML(node.el, result, base);
      }
      node.spans = result.spans;
      node.offset = this.pages[n].from + result.offset;
      node.domIndex = null;
      node.ready = true;
    }
    this.update(keepBottom);
    if (node && this.pendingLine?.number === n) {
      const {line} = this.pendingLine;
      this.pendingLine = null;
      this.revealLine(line, n);
    }
    if (node) this.onPage(n);
  }
  revealLine(line, n = atOrBefore(this.pages, line, firstLine)) {
    const page = this.pages[n], node = this.nodes.get(n);
    const ratio = Math.max(0, line - page.line) / (page.last - page.line + 1);
    const el = this.element;
    let top = this.positions[n] + ratio * this.heights[n] + this.offset();
    if (node?.ready) {
      const target = node.el.querySelector('[data-source-line="' + line + '"]');
      if (target) top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    }
    this.pendingLine = node?.ready ? null : {number:n, line};
    el.scrollTop = Math.max(0, top - 12);
    this.update();
  }
  sync(editor, line) {
    const el = this.element, scroll = editor.getScrollTop();
    const max = editor.getScrollHeight() - editor.getLayoutInfo().height;
    if (scroll <= 0 || max <= 0) el.scrollTop = 0;
    else if (scroll >= max - 1) el.scrollTop = el.scrollHeight;
    else if (line) this.revealLine(line);
    else {
      const visible = editor.getVisibleRanges()[0];
      if (visible) this.revealLine(visible.startLineNumber);
    }
    this.schedule();
  }
  range(hit, scroll) {
    const n = atOrBefore(this.pages, hit.start, firstOffset);
    const node = this.nodes.get(n);
    if (!node?.ready) {
      if (scroll) this.revealLine(this.pages[n].line, n);
      return null;
    }
    const pair = visibleOffsets(node.spans, hit.start - node.offset, hit.end - node.offset);
    if (!pair) {
      if (scroll) this.revealLine(this.pages[n].line, n);
      return null;
    }
    node.domIndex ||= indexPreview(node.el);
    return node.domIndex.range(...pair);
  }
  containsHit(number, hit) {
    return hit && atOrBefore(this.pages, hit.start, firstOffset) === number;
  }
}
