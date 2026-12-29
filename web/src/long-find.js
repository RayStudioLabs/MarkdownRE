import {readSize} from './document-source.js';

// One outstanding page or output chunk per worker. The watchdog only charges
// time spent in the worker, not disk I/O, and can interrupt a native regexp
// even when it never returns control to the worker's event loop.
export function startFind(FindWorker, {getText, source, width, pattern, anchor, page, replacement, preview,
  beginReplace, current = () => true, finish, fail, settled}, workerTimeout = 6000) {
  const version = source?.version;
  let length = source?.length, local, worker, transaction, cancelled = false, committing = false;
  let watchdog, sent, remaining;
  const stale = () => !current() || source && (source.version !== version || source.length !== length);
  const timer = setTimeout(() => {
    try {
      if (stale()) return failed();
      if (preview) length = preview.length;
      else if (!source) {
        local = getText();
        length = local.length;
      }
      if (replacement) transaction = beginReplace();
      remaining = 20000 + Math.min(100000, length / 500);
      worker = new FindWorker();
      worker.onmessage = receive;
      worker.onerror = worker.onmessageerror = () => failed('findTooComplex');
      post({type:'start', length, pattern, width, anchor, page, replacement, blocks:preview?.blocks});
    } catch { failed(); }
  }, page || replacement ? 0 : 120);

  function retire(success) {
    // A successful commit synchronously refreshes the search UI. The old
    // search can be retired then, but the edit is already being published.
    if (cancelled || committing) return;
    cancelled = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    worker?.terminate();
    transaction?.abort();
    settled?.(success);
  }
  function cancel() { retire(false); }
  function failed(reason = 'documentFailed') {
    if (cancelled) return;
    cancel();
    fail(reason);
  }
  function post(data) {
    if (cancelled) return;
    if (stale()) return failed();
    if (remaining <= 0) return failed('findTooComplex');
    sent = performance.now();
    watchdog = setTimeout(() => failed('findTooComplex'), Math.min(workerTimeout, remaining));
    worker.postMessage(data);
  }
  async function read(start, size) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start < 0 ||
        size < 1 || size > readSize || start + size > length) throw new Error('Invalid read');
    // A null response lets the reader verify a split surrogate on a random
    // seek. Every other short or failed read aborts the whole operation.
    if (preview) return preview.read(start, size);
    if (source) return source.read(start, size).catch(() => null);
    if (/[\uDC00-\uDFFF]/.test(local[start])) return null;
    if (/[\uDC00-\uDFFF]/.test(local[start + size])) size--;
    return local.slice(start, start + size);
  }
  async function receive({data}) {
    if (cancelled) return;
    clearTimeout(watchdog);
    remaining -= performance.now() - sent;
    try {
      if (stale()) return failed();
      if (data.type === 'read') {
        post({type:'input', text:await read(data.start, data.length)});
      } else if (data.type === 'write') {
        await transaction.append(data.text);
        post({type:'written'});
      } else if (data.type === 'done') {
        worker.terminate();
        worker = null;
        let result = data;
        if (transaction) {
          committing = true;
          try { result = await transaction.commit(); }
          finally { committing = false; }
        }
        // A commit can synchronously notify the editor, causing refresh()
        // to retire this job. The completion still carries its new anchor.
        transaction = null;
        retire(true);
        finish(result);
      } else failed(data.message === 'Invalid read' ? 'documentFailed' : 'findTooComplex');
    } catch { failed(); }
  }
  return cancel;
}
