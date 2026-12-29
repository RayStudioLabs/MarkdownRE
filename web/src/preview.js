import PreviewWorker from './preview-worker.js?worker';
import {PreviewPages, setPreviewHTML} from './preview-pages.js';
import {syncPreviewScroll} from './scroll-sync.js';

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

export function createPreview({element, getText, getRange, getBase, onReady, onPage, onError}) {
  let worker, pages, timer, version = 0;
  let job, running = false, indexed = false, changes = null;
  function stop() {
    clearTimeout(timer);
    worker?.close();
    worker = null;
    job = changes = null;
    indexed = false;
    pages?.dispose();
    pages = null;
    element.removeAttribute('aria-busy');
    element.replaceChildren();
  }

  async function execute(data) {
    running = true;
    try {
      worker ||= renderer();
      const result = await worker.run(data);
      if (result.id !== version) return;
      if (result.type === 'resync') {
        changes = null;
        job = {id:version, large:true};
      } else if (result.type === 'index') {
        indexed = true;
        changes ||= [];
        pages ||= new PreviewPages(element, requestPage, onPage);
        pages.setIndex(result.pages, result.headings);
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
      if (data.id !== version) return;
      worker?.close();
      worker = null;
      indexed = false;
      changes = null;
      if (data.type === 'page') {
        // An exceptional fragment must not prevent viewing the rest of the
        // file. Only textContent is used for this fallback.
        const page = pages.pages[data.number];
        const plain = getRange(page.from, page.to);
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
    if (!indexed) {
      job = {id:version, large:true};
      dispatch();
    } else {
      execute({type:'page', id:version, number});
    }
  }
  function dispatch() {
    timer = null;
    if (!job || running) return;
    const data = {type:'document', ...job};
    if (data.large && indexed && changes) data.changes = changes;
    else data.text = getText();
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
      if (!large || !edits || !changes || changes.length + edits.length > 512) changes = null;
      else changes.push(...edits);
      job = {id, large, length};
      element.setAttribute('aria-busy', 'true');
      if (immediate) dispatch();
      else timer = setTimeout(dispatch, large ? 160 : 100);
    },
    sync(editor) {
      if (pages) pages.sync(editor);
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
