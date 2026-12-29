import PreviewWorker from './preview-worker.js?worker';
import {PreviewPages, setPreviewHTML} from './preview-pages.js';
import {planPagePatch} from './preview-index.js';
import {syncPreviewScroll} from './scroll-sync.js';
import {readSize} from './document-source.js';

// One in-flight operation per document bounds the queue. A slow or broken
// worker can be stopped without blocking the editor or losing the model.
function renderer() {
  const worker = new PreviewWorker();
  let pending;
  const done = (result, error) => {
    if (!pending) return;
    const {timer, resolve, reject} = pending;
    clearTimeout(timer);
    pending = null;
    if (error) reject(error);
    else resolve(result);
  };
  worker.onmessage = ({data}) => done(data, data.type === 'error' ? new Error(data.message) : null);
  worker.onerror = error => done(null, new Error(error.message || 'Worker error'));
  return {
    run(data) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.terminate();
          done(null, new Error('Preview timeout'));
        }, data.type === 'page' ? 8000 : 20000);
        pending = {timer, resolve, reject};
        worker.postMessage(data);
      });
    },
    close() {
      worker.terminate();
      done(null, new Error('Cancelled'));
    }
  };
}

export function createPreview({element, getText, getRange, getSource, getBase, onReady, onPage, onError}) {
  let worker, pages, timer, version = 0;
  let job, running = false, indexed = false, changes = null, diskBase = null;
  function stop() {
    clearTimeout(timer);
    worker?.close();
    worker = null;
    job = changes = diskBase = null;
    indexed = false;
    pages?.dispose();
    pages = null;
    element.removeAttribute('aria-busy');
    element.replaceChildren();
  }

  async function run(data) {
    const source = getSource();
    if (data.type === 'document' && source) {
      if (data.plan) {
        const {id, base, plan} = data;
        const raw = await source.read(plan.from, plan.to - plan.from);
        if (id !== version) return;
        return worker.run({type:'patch', id, base, plan, raw});
      }
      let start = 0, result;
      while (start < source.length && data.id === version) {
        const text = await source.read(start, Math.min(readSize, source.length - start));
        if (data.id !== version) break;
        const chunk = {type:'chunk', id:data.id, text, first:!start, last:start + text.length === source.length};
        try {
          result = await worker.run(chunk);
        } catch (error) {
          if (start || data.id !== version || chunk.last) throw error;
          // If the optional first screen timed out, retry the structural
          // pass on its own. Pages have independent timeouts and fallbacks.
          worker.close();
          worker = renderer();
          result = await worker.run({...chunk, skipFirst:true});
        }
        if (result.type === 'first' && data.id === version && !pages) setPreviewHTML(element, result, getBase());
        start += text.length;
      }
      return result;
    }
    if (data.type === 'page' && (source || !indexed)) {
      const page = data.page = pages.pages[data.number];
      data.raw = source ? await source.read(page.from, page.to - page.from) : getRange(page.from, page.to);
      if (data.id !== version) return;
    }
    return worker.run(data);
  }

  async function execute(data) {
    running = true;
    try {
      worker ||= renderer();
      const result = await run(data);
      if (data.id !== version) return;
      if (result.type === 'resync') {
        changes = null;
        job = {id:version, large:true, length:data.length};
      } else if (result.type === 'index' || result.type === 'patch') {
        indexed = true;
        changes ||= [];
        const source = getSource();
        if (source) diskBase = {id:version, source, sourceVersion:source.version, length:source.length};
        if (result.type === 'patch') pages.patch(result.patch);
        else {
          pages ||= new PreviewPages(element, requestPage, onPage);
          pages.setIndex(result.pages, result.headings);
        }
        onReady([], pages);
      } else if (result.type === 'page') {
        pages.loaded(result.number, result, getBase());
      } else {
        pages?.dispose();
        pages = null;
        setPreviewHTML(element, result, getBase());
        element.removeAttribute('aria-busy');
        onReady(result.spans, null);
      }
    } catch (error) {
      // A superseded page read may be rejected by the disk source before
      // reaching the worker. Its complete structural index is still valid.
      if (data.id !== version && data.type === 'page' && data.page && data.raw == null) return;
      worker?.close();
      worker = null;
      indexed = false;
      changes = diskBase = null;
      if (data.id !== version) return;
      if (data.type === 'page') {
        // An exceptional fragment must not prevent viewing the rest of the
        // file. Only textContent is used for this fallback.
        const page = pages.pages[data.number];
        const plain = data.raw ?? (getSource() ? onError(error) : getRange(page.from, page.to));
        pages.loaded(data.number, {plain, spans:[{start:0, visible:0, length:plain.length}], offset:0}, getBase());
      } else {
        pages?.dispose();
        pages = null;
        element.removeAttribute('aria-busy');
        element.textContent = onError(error);
        onReady([], null);
      }
    } finally {
      running = false;
      if (job && !timer) dispatch();
      // WKWebView may stop animation frames in a background tab. Start the
      // next visible page directly when the previous worker request finishes.
      else if (!job && pages) pages.update();
    }
  }
  function requestPage(number) {
    if (job || running) return;
    execute({type:'page', id:version, number});
  }
  function dispatch() {
    timer = null;
    if (!job || running) return;
    const data = {type:'document', ...job};
    const source = getSource();
    // The worker's preview ID and the host's edit version advance separately.
    if (source && diskBase?.source === source && changes && source.version === diskBase.sourceVersion + changes.length) {
      data.base = diskBase.id;
      data.plan = planPagePatch(pages.pages, changes, diskBase.length, source.length);
    } else if (!source) {
      if (data.large && indexed && changes) data.changes = changes;
      else data.text = getText();
    }
    // Only a current, completed worker response can establish a new base.
    diskBase = null;
    changes = data.large ? [] : null;
    indexed = data.large;
    job = null;
    execute(data);
  }

  return {
    get pages() { return pages; },
    hide() {
      version++;
      stop();
    },
    update({large, length, edits, immediate = false}) {
      const id = ++version;
      clearTimeout(timer);
      timer = null;
      if (!length) {
        stop();
        onReady([], null);
        return;
      }
      // Each batch is one Monaco event with a shared base. Bound the work
      // when many edits arrive during a single preview debounce interval.
      if (!large || !edits || !changes || changes.length >= 32) changes = null;
      else if (getSource()) {
        // Disk patches need only offsets. Do not hold a large pasted string
        // in the debounce queue while the native cache accepts the write.
        if (!diskBase || edits.length !== 1) changes = null;
        else {
          const {rangeOffset:start, rangeLength, text} = edits[0];
          changes.push({start, end:start + rangeLength, delta:text.length - rangeLength});
        }
      } else if (changes.length * length > 32 * 1024 * 1024) changes = null;
      else changes.push(edits);
      job = {id, large, length};
      element.setAttribute('aria-busy', 'true');
      if (immediate) dispatch();
      else timer = setTimeout(dispatch, large ? 160 : 100);
    },
    sync(editor, line) {
      if (pages) pages.sync(editor, line);
      else syncPreviewScroll(editor, element);
    }
  };
}

// Export uses a fresh snapshot and an isolated worker. The visible, virtual
// preview may contain only one section, or may not exist in editor-only mode.
export async function printablePreview(text, large, base) {
  const worker = renderer();
  const content = document.createElement('main');
  try {
    const result = await worker.run({type:'document', id:1, text, large});
    if (result.type === 'index') {
      const part = document.createElement('div');
      for (let number = 0; number < result.pages.length; number++) {
        const page = await worker.run({type:'page', id:1, number});
        setPreviewHTML(part, page, base);
        while (part.firstChild) content.appendChild(part.firstChild);
      }
    } else {
      setPreviewHTML(content, result, base);
    }
    return content;
  } finally {
    worker.close();
  }
}
