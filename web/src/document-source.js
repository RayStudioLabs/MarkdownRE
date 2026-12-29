import {PieceDocument} from './piece-document.js';

// No paths cross this bridge. All positions are logical LF-normalized UTF-16
// offsets except the physical pairs and append position in editSource.
export const readSize = 256 * 1024;
export const writeSize = 64 * 1024;
let nextRequest = 0;

export function documentSource(metadata, bridge, failed, onFailure = () => {}) {
  const {id} = metadata;
  const book = new PieceDocument(metadata);
  const pending = new Map(), writes = new Map(), reads = new Map();
  let closed = false, indexTask, fenceTask, error, active, promote = !!metadata.promote;
  function request(type, data) {
    if (closed || error) return Promise.reject(new Error(error || failed()));
    return new Promise((resolve, reject) => {
      const request = ++nextRequest;
      const timer = setTimeout(() => {
        pending.delete(request);
        reject(new Error(failed()));
      }, 30000);
      pending.set(request, {resolve, reject, timer, version:book.version, type, ...data});
      bridge(type, {sourceId:id, version:book.version, request, ...data});
    });
  }
  function read(start, size) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start < 0 ||
        size < 1 || size > readSize || start + size > book.length) return Promise.reject(new Error(failed()));
    const key = book.version + ':' + start + ':' + size;
    if (reads.has(key)) return reads.get(key);
    const task = request('readSource', {start, length:size});
    reads.set(key, task);
    const clear = () => reads.delete(key);
    task.then(clear, clear);
    return task;
  }
  async function indexRest() {
    while (!book.ready) await read(book.scanned, Math.min(readSize, book.length - book.scanned));
    return book;
  }
  async function scanFences(line, version) {
    // Structural edits can invalidate later block boundaries. Repair this
    // prefix lazily, independently of text display and only when needed.
    const fences = book.fences, end = book.offsetAt(line);
    fences.carry = '';
    for (let start = book.offsetAt(fences.through); start < end;) {
      const text = await read(start, Math.min(readSize, end - start));
      if (version !== book.version || closed) throw new Error(failed());
      fences.scan(text, false);
      start += text.length;
    }
  }
  function send(change) {
    // Send synchronously, in event order, before an immediate Save/Close can
    // reach the host. Retain inserts only until the host has accepted them.
    const message = {sourceId:id, ...change};
    if (promote) { message.promote = true; promote = false; }
    writes.set(message.version, message);
    bridge('editSource', message);
  }
  function writeResult(message) {
    const record = writes.get(message.version);
    if (!record) return;
    if (message.error) {
      record.failed = true;
      error ||= message.error;
    } else writes.delete(message.version);
    if (!writes.size && error) {
      error = null;
      onFailure(null);
    } else if (error) onFailure(error);
  }
  function begin(changes) {
    if (closed || error) throw new Error(error || failed());
    active?.abort();
    if (promote) send(book.install(book.state(0)));
    const draft = book.stage(changes);
    const token = ++nextRequest;
    let inFlight = false;
    const check = () => {
      if (active !== session || closed || error || inFlight) throw new Error(error || failed());
    };
    const session = {
      async append(text) {
        check();
        if (!text) return;
        if (typeof text !== 'string' || text.length > writeSize || text.includes('\r') ||
            /[\uDC00-\uDFFF]/.test(text[0]) || /[\uD800-\uDBFF]/.test(text.at(-1))) throw new Error(failed());
        inFlight = true;
        try {
          await request('stageSource', {token, offset:draft.length, text});
          draft.append(text);
        } finally { inFlight = false; }
      },
      async pull(pasteId, start) {
        check();
        inFlight = true;
        try {
          const {text, end} = await request('stageSource', {token, offset:draft.length, pasteId, start});
          if (!Number.isSafeInteger(end) || end <= start || typeof text !== 'string' ||
              !text.length || text.length > writeSize || text.includes('\r')) throw new Error(failed());
          draft.append(text);
          return end;
        } finally { inFlight = false; }
      },
      commit() {
        check();
        const {change, cursor} = draft.commit();
        active = null;
        if (draft.length) Object.assign(change, {staged:token, stagedLength:draft.length});
        send(change);
        return {cursor, length:draft.length};
      },
      abort() {
        if (active !== session) return;
        active = null;
        draft.abort();
        bridge('abortSource', {sourceId:id, token});
      }
    };
    active = session;
    return session;
  }
  return {
    id, book, begin,
    get length() { return book.length; },
    get version() { return book.version; },
    get error() { return error; },
    get pendingWrites() { return writes.size; },
    get canRetry() { return !!error && [...writes.values()].every(message => message.failed); },
    retry() {
      if (!this.canRetry) return;
      for (const message of writes.values()) {
        delete message.failed;
        bridge('editSource', message);
      }
    },
    read,
    // The preview's initial sequential scan populates the same line map. Only
    // read any missing tail if editing starts before the preview has finished.
    index() {
      if (book.ready) return Promise.resolve(book);
      indexTask ||= indexRest().finally(() => { indexTask = null; });
      return indexTask;
    },
    async fenceBefore(line) {
      const version = book.version;
      while (!book.fences.known(line)) {
        if (fenceTask?.version !== version) fenceTask = {version, promise:scanFences(line, version)};
        const task = fenceTask;
        try { await task.promise; }
        finally { if (fenceTask === task) fenceTask = null; }
        if (closed || version !== book.version) throw new Error(failed());
      }
      return book.fences.before(line);
    },
    promote() {
      if (promote && book.ready) send(book.install(book.state(0)));
    },
    change(changes, options) {
      if (closed || error) throw new Error(error || failed());
      active?.abort();
      send(book.change(changes, options));
    },
    history(direction) {
      if (closed || error) return;
      active?.abort();
      const result = book.history(direction);
      if (!result) return;
      send(result.change);
      return result.cursor;
    },
    copy(start, length) { return request('copySource', {start, length}); },
    receive(message) {
      if (closed || message.sourceId !== id) return;
      if (message.type === 'sourceEdited') { writeResult(message); return; }
      const item = pending.get(message.request);
      if (!item) return;
      pending.delete(message.request);
      clearTimeout(item.timer);
      if (message.error || item.version !== book.version) {
        item.reject(new Error(message.error || failed()));
      } else if (item.type === 'stageSource' && message.type === 'sourceStaged') {
        item.resolve(message);
      } else if (item.type === 'copySource' && message.type === 'sourceCopied') {
        item.resolve();
      } else if (item.type === 'readSource' && message.type === 'sourceRange') {
        const text = message.text;
        if (typeof text !== 'string' || !text || (text.length !== item.length && text.length !== item.length - 1)) {
          item.reject(new Error(failed()));
          return;
        }
        if (item.start === book.scanned && !book.ready) book.scan(text, item.start);
        item.resolve(text);
      } else item.reject(new Error(failed()));
    },
    close() {
      active?.abort();
      closed = true;
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error(failed()));
      }
      pending.clear();
      writes.clear();
      reads.clear();
    }
  };
}
