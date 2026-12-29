import {EditorRows, windowRows, windowUnits} from './editor-rows.js';

const clamp = (x, low, high) => Math.max(low, Math.min(x, high));
const lowSurrogate = c => c >= 0xdc00 && c <= 0xdfff;
const normalized = text => text.replace(/\r\n?/g, '\n');

// Build the first window before creating Monaco. The other lines are represented
// by two view zones, so its own scrolling, mouse wheel and scrollbar still work.
export async function firstWindow(source, cursor = 0) {
  const book = await source.index();
  const rows = new EditorRows(book);
  const area = rows.plan(rows.row(cursor));
  const text = await rows.read(source, area);
  return {rows, window:rows.project(area, text)};
}

export class PagedEditor {
  constructor(editor, source, module, container, {changed, windowChanged, failed, focus}) {
    this.editor = editor;
    this.model = editor.getModel();
    this.container = container;
    this.source = source;
    this.book = source.book;
    this.module = module;
    this.changed = changed;
    this.windowChanged = windowChanged;
    this.failed = failed;
    this.focus = focus;
    this.zones = [];
    this.anchor = this.head = 0;
    this.request = 0;
    this.disposables = [];
    this.installing = false;
    this.container.dataset.source = 'disk';
    module.updateEditorSize(editor, true);
    this.disposables.push(editor.onDidScrollChange(e => {
      if (e.scrollTopChanged && !this.installing) this.schedule();
    }));
    this.disposables.push(editor.onDidChangeCursorSelection(e => {
      if (this.installing || !this.window || this.busy) return;
      this.selectionChanged(e);
    }));
    this.disposables.push(editor.onDidLayoutChange(() => this.schedule()));
    this.disposables.push(editor.onDidCompositionStart(() => {
      this.composing = true;
      this.book.typing = null;
    }));
    this.disposables.push(editor.onDidCompositionEnd(() => {
      this.composing = false;
      this.book.typing = null;
      this.schedule();
    }));
  }
  get height() { return this.module.lineHeight(this.editor); }
  get selection() { return [Math.min(this.anchor,this.head), Math.max(this.anchor,this.head)]; }
  get outside() { return !!this.window && !this.window.covers(...this.selection); }
  get topRow() { return Math.max(0, Math.floor(this.editor.getScrollTop() / this.height)); }
  get visibleLine() { return this.rows ? this.rows.line(this.topRow) + 1 : 1; }
  get ready() { return !!this.window && !this.disposed && !this.busy; }
  mount({window, rows}, cursor = 0, reset = false) {
    this.head = this.anchor = clamp(cursor, 0, this.book.length);
    this.rows = rows;
    this.apply(window, this.center(this.head), reset);
    this.focus();
  }
  dispose() {
    this.disposed = true;
    this.request++;
    if (this.frame) cancelAnimationFrame(this.frame);
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables = [];
    this.removeZones();
    this.module.pagedOptions(this.editor, null);
    for (const key of ['source','start','end','firstLine','lines','modelUnits','version']) delete this.container.dataset[key];
    this.container.removeAttribute('aria-busy');
    this.window = null;
  }
  loading(flag) {
    if (this.busy === flag) return;
    this.busy = flag;
    if (flag) this.container.setAttribute('aria-busy', 'true');
    else this.container.removeAttribute('aria-busy');
    this.editor.updateOptions({readOnly:!!this.source.error || flag});
  }
  removeZones() {
    if (!this.zones.length) return;
    this.editor.changeViewZones(accessor => {
      for (const id of this.zones) accessor.removeZone(id);
      this.zones = [];
    });
  }
  layoutZones() {
    const {first, last} = this.window;
    this.removeZones();
    this.editor.changeViewZones(accessor => {
      const add = (afterLineNumber, heightInLines) => {
        if (heightInLines > 0) this.zones.push(accessor.addZone({
          afterLineNumber, heightInLines, domNode:document.createElement('div'), suppressMouseDown:true
        }));
      };
      add(0, first);
      add(this.model.getLineCount(), this.rows.count - last - 1);
    });
  }
  annotate() {
    const {start, end, first} = this.window;
    Object.assign(this.container.dataset, {start, end, firstLine:this.rows.line(first) + 1,
      lines:this.book.lines, modelUnits:this.model.getValueLength(), version:this.source.version});
  }
  center(offset) {
    return Math.max(0, this.rows.row(offset) * this.height - Math.floor(this.editor.getLayoutInfo().height / 2));
  }
  local(offset) { return this.model.getPositionAt(this.window.local(offset)); }
  global(position) { return this.window.global(this.model.getOffsetAt(position)); }
  range(start, end) {
    if (!this.ready || !this.window.covers(start, end)) return null;
    const a = this.local(start), b = this.local(end);
    return {startLineNumber:a.lineNumber, startColumn:a.column, endLineNumber:b.lineNumber, endColumn:b.column};
  }
  restoreSelection() {
    const a = this.local(this.anchor), b = this.local(this.head);
    this.editor.setSelection({selectionStartLineNumber:a.lineNumber, selectionStartColumn:a.column,
      positionLineNumber:b.lineNumber, positionColumn:b.column});
  }
  apply(window, top, reset = true) {
    const editor = this.editor;
    this.installing = true;
    try {
      const left = editor.getScrollLeft();
      this.removeZones();
      this.window = window;
      this.needsReflow = false;
      this.readFailed = false;
      if (reset) this.module.setEditorText(editor, window.text);
      this.module.pagedOptions(editor, n => {
        const row = this.window.first + n - 1;
        return this.rows.continuation(row) ? '↳' : String(this.rows.line(row) + 1);
      }, this.book.lines);
      this.layoutZones();
      this.restoreSelection();
      editor.setScrollLeft(left, 1);
      editor.setScrollTop(top, 1);
      this.annotate();
      this.loading(false);
    } finally { this.installing = false; }
    this.windowChanged();
  }
  selectionChanged(event) {
    const selection = event.selection;
    const a = this.global(selection.getSelectionStart()), b = this.global(selection.getPosition());
    if (this.outside && event.source === 'mouse' && !selection.isEmpty() &&
        (a === this.window.start || a === this.window.end)) {
      this.head = b;
    } else {
      this.anchor = a;
      this.head = b;
    }
    // Bring both sides of the caret into the model before the next arrow,
    // backspace or delete reaches the end of this temporary window.
    if (this.selection[0] === this.selection[1]) this.schedule();
  }
  schedule() {
    if (this.installing || this.disposed || this.frame || !this.window || this.composing) return;
    const update = () => {
      this.frame = 0;
      if (!this.ready || this.installing || this.composing || this.moving || this.source.error) return;
      const visible = Math.max(1, Math.ceil(this.editor.getLayoutInfo().height / this.height));
      const top = this.topRow;
      const {first, last} = this.window;
      const margin = Math.min(96, Math.max(0, Math.floor((last - first - visible) / 4)));
      if (this.needsReflow || (top < first + margin && first > 0) ||
          (top + visible > last - margin && last + 1 < this.rows.count)) {
        const row = Math.min(this.rows.count - 1, top + Math.floor(visible / 2));
        const area = this.rows.plan(row);
        if (this.needsReflow || area.first !== first || area.last !== last) this.load(area, null);
      }
    };
    if (document.hidden) { this.frame = -1; queueMicrotask(update); }
    else this.frame = requestAnimationFrame(update);
  }
  async load(area, top, current = () => true) {
    const request = ++this.request, version = this.source.version;
    const moving = top == null;
    if (moving) this.moving = request;
    else this.loading(true);
    try {
      const raw = await this.rows.read(this.source, area);
      if (this.disposed || request !== this.request || version !== this.source.version || !current()) return false;
      if (moving && (this.composing || this.topRow < area.first || this.topRow > area.last)) return false;
      this.apply(this.rows.project(area, raw), moving ? this.editor.getScrollTop() : top);
      return true;
    } catch (error) {
      if (this.disposed || request !== this.request || version !== this.source.version) return false;
      // The history or replacement may already have changed the disk view.
      // Never translate input through the last successfully displayed page.
      this.readFailed = true;
      this.loading(true);
      this.failed(error);
      return false;
    } finally {
      if (this.moving === request) {
        this.moving = null;
        if (!this.readFailed) this.schedule();
      }
      if (!this.disposed && request === this.request && !moving && this.busy && !this.readFailed) this.loading(false);
    }
  }
  async reveal(start, end, current = () => true, anchor = start) {
    if (this.disposed || !current()) return null;
    const row = this.rows.row(start), top = this.center(start);
    if (!this.window?.covers(start, end) || this.busy) {
      const area = this.rows.plan(row);
      if (!await this.load(area, top, current)) return null;
    } else this.request++;
    if (!current() || this.disposed) return null;
    this.anchor = anchor;
    this.head = end;
    this.installing = true;
    try {
      this.restoreSelection();
      this.editor.setScrollTop(top, 1);
      const range = this.range(Math.min(start,end), Math.max(start,end));
      if (range) this.editor.revealRangeInCenter(range, 1);
      return range;
    } finally {
      this.installing = false;
      this.windowChanged();
    }
  }
  // Regular typing is already reflected in Monaco. Translate its local
  // offsets once, then leave the model, composition and caret untouched.
  modelChanged(event) {
    if (this.installing || this.disposed || !this.window) return;
    if (event.isUndoing || event.isRedoing) {
      this.history(event.isUndoing ? 'undo' : 'redo');
      return;
    }
    const previous = this.window;
    const [a, b] = this.selection;
    const remoteSelection = this.outside && event.changes.length === 1;
    const edits = event.changes.map(change => {
      const start = previous.global(change.rangeOffset);
      const end = previous.global(change.rangeOffset + change.rangeLength);
      if (remoteSelection && change.rangeOffset === previous.local(a) &&
          change.rangeOffset + change.rangeLength === previous.local(b)) {
        return {rangeOffset:a, rangeLength:b-a, text:change.text};
      }
      return {rangeOffset:start, rangeLength:end-start, text:change.text};
    });
    if (!edits.length) return;
    const first = edits.at(-1);
    const after = first.rangeOffset + first.text.length;
    const group = this.composing ? 'composition' : a === b || (first.rangeOffset === a && first.rangeLength === b-a);
    this.source.change(edits, {group, before:b, after});
    this.request++;
    this.rows = new EditorRows(this.book);
    this.anchor = this.head = after;
    const size = this.model.getValueLength(), count = this.model.getLineCount();
    // Keep the actual separators in their post-edit positions until the next
    // projection arrives. Synchronous input bursts and IME composition cannot
    // tolerate a read-only gap, even when a long line gains a visual row.
    const hadSeparators = previous.cuts.length > 0;
    previous.shift(event.changes);
    if (remoteSelection) {
      previous.start = Math.min(a, previous.start);
      previous.first = this.rows.row(previous.start);
    }
    previous.end = previous.start + size - previous.cuts.length;
    const last = previous.first + count - 1;
    const newSeparators = this.rows.row(previous.end) - previous.first >= count;
    this.needsReflow ||= remoteSelection || hadSeparators || newSeparators ||
      size > windowUnits || count > windowRows + 64;
    if (last !== previous.last || remoteSelection) {
      previous.last = last;
      const top = remoteSelection ? this.center(after) : this.editor.getScrollTop();
      this.installing = true;
      try {
        this.layoutZones();
        this.editor.setScrollTop(top, 1);
      } finally { this.installing = false; }
    }
    this.annotate();
    this.schedule();
    this.changed(edits);
  }
  reloadAt(cursor, supplied) {
    const area = this.rows.plan(this.rows.row(cursor));
    const top = this.center(cursor);
    if (area.end === area.start) {
      this.apply(this.rows.project(area, ''), top);
    } else if (supplied != null && area.start >= supplied.start && area.end <= supplied.start + supplied.text.length) {
      // A paste may be many megabytes. Make a detached copy of just the
      // visible window so its short substring cannot retain the clipboard.
      let start = area.start - supplied.start;
      let end = area.end - supplied.start;
      if (lowSurrogate(supplied.text.charCodeAt(start))) { start--; area.start--; }
      if (lowSurrogate(supplied.text.charCodeAt(end))) end--;
      const text = supplied.text.slice(start, end).split('').join('');
      this.apply(this.rows.project(area, text), top);
    } else {
      void this.load(area, top);
    }
  }
  replace(start, end, text, cursor) {
    if (this.disposed || this.source.error || !this.book.ready) return false;
    text = normalized(text);
    cursor ??= start + text.length;
    const edit = {rangeOffset:start, rangeLength:end - start, text};
    const old = this.window;
    let supplied;
    if (start === 0 && end === this.source.length) supplied = {start:0, text};
    else if (old && !this.busy && old.covers(start,end) && !old.cuts.length) {
      const value = this.editor.getValue();
      supplied = {start:old.start, text:value.slice(0,start-old.start) + text + value.slice(end-old.start)};
    } else if (text) supplied = {start, text};
    this.source.change([edit], {before:end, after:cursor});
    this.request++;
    this.rows = new EditorRows(this.book);
    this.anchor = this.head = cursor;
    this.reloadAt(cursor, supplied);
    this.changed([edit]);
    return true;
  }
  history(direction) {
    const cursor = this.source.history(direction);
    if (cursor === undefined) return false;
    this.request++;
    this.rows = new EditorRows(this.book);
    this.anchor = this.head = cursor;
    this.reloadAt(cursor);
    this.changed(null);
    return true;
  }
  selectAll() {
    this.installing = true;
    this.anchor = 0;
    this.head = this.book.length;
    try { this.restoreSelection(); } finally { this.installing = false; }
    this.windowChanged();
  }
  async copy(cut) {
    const [a,b] = this.selection, version = this.source.version;
    if (a === b) return;
    try {
      await this.source.copy(a,b-a);
      if (cut && !this.disposed && this.source.version === version && this.selection[0] === a && this.selection[1] === b) {
        this.replace(a,b,'');
      }
    } catch (error) {
      if (!this.disposed && version === this.source.version) this.failed(error);
    }
  }
  command(command) {
    if (command === 'undo' || command === 'redo') { this.history(command); return true; }
    if (!this.ready) return false;
    if (command === 'selectAll') { this.selectAll(); return true; }
    if ((command === 'cut' || command === 'copy') && (this.outside || this.window.cuts.length)) {
      void this.copy(command === 'cut');
      return true;
    }
    return false;
  }
  keydown(event) {
    if (event.isComposing || this.composing || event.altKey) return false;
    const {key, shiftKey} = event, command = event.metaKey || event.ctrlKey;
    if (command && key.toLowerCase() === 'z') return this.command(shiftKey ? 'redo' : 'undo');
    if (command && key.toLowerCase() === 'y') return this.command('redo');
    if (!this.ready) return false;
    if (command && key.toLowerCase() === 'a') return this.command('selectAll');
    if (command && ['c','x'].includes(key.toLowerCase())) return this.command(key.toLowerCase() === 'c' ? 'copy' : 'cut');
    const [a,b] = this.selection;
    if (command && (key === 'Home' || key === 'End' || (event.metaKey && (key === 'ArrowUp' || key === 'ArrowDown')))) {
      const offset = key === 'Home' || key === 'ArrowUp' ? 0 : this.book.length;
      void this.reveal(offset, offset, () => true, shiftKey ? this.anchor : offset);
      return true;
    }
    if (this.outside && a !== b && (key === 'Delete' || key === 'Backspace')) return this.replace(a,b,'');
    if (this.outside && a !== b && !command && key.startsWith('Arrow') && !shiftKey) {
      const offset = key === 'ArrowDown' || key === 'ArrowRight' ? b : a;
      void this.reveal(offset,offset);
      return true;
    }
    if (a === b && !command && (key === 'Backspace' || key === 'Delete')) {
      // A visual continuation has two caret positions for one source offset.
      // Skip its separator before Monaco erases the adjacent real character.
      if (this.window.cuts.length) {
        const local = this.model.getOffsetAt(this.editor.getPosition());
        const forward = key === 'Delete';
        if (this.window.separators.includes(forward ? local : local - 1))
          this.editor.setPosition(this.model.getPositionAt(local + (forward ? 1 : -1)));
      }
      if (key === 'Backspace' && a && a === this.window.start && !this.rows.continuation(this.window.first)) return this.replace(a-1,a,'');
      if (key === 'Delete' && a < this.book.length && a === this.window.end && !this.rows.continuation(this.window.last+1)) return this.replace(a,a+1,'');
    }
    return false;
  }
}
