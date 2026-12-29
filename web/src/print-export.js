import {readSize} from './document-source.js';
import {createPreviewWorker} from './preview.js';
import {maxPageChars, maxPageMarkup as maxMarkup} from './preview-index.js';
import {setPreviewHTML} from './preview-pages.js';

// The preview index chooses safe Markdown boundaries. Group several of those
// fragments per print job so short paragraphs don't each start a new sheet.
// Also cap expanded markup (notably MathJax SVG), independent of source size.
const maxUnits = 32 * 1024, maxLines = 432, maxFragments = 12;

async function indexDocument(job, large) {
  const length = job.source ? job.source.length : job.text.length;
  // Preserve the normal single Markdown parse for small documents, including
  // footnotes and references. Never give a disk document to the parser whole.
  if (!job.source && !large && length <= maxPageChars && job.text.split('\n', maxLines + 1).length <= maxLines) {
    return {from:0, to:length, line:1, last:1};
  }
  for (let start = 0; start < length;) {
    let size = Math.min(readSize, length - start);
    // Native reads already move a cut back from a split surrogate pair.
    if (!job.source && start + size < length && /[\uD800-\uDBFF]/.test(job.text[start + size - 1])) size--;
    const text = await job.read(start, size);
    const last = start + text.length === length;
    const result = await job.worker.run({type:'chunk', id:1, text, first:!start, last, print:true, skipFirst:true});
    job.check();
    if (last) return result.next;
    start += text.length;
  }
}

function appendFragment(content, part, continuedTable) {
  // pageInput inserts a synthetic header at a table continuation. Within a
  // batch the browser repeats the header at real page breaks instead.
  const table = content.lastElementChild, next = part.firstElementChild;
  if (continuedTable && table?.tagName === 'TABLE' && next?.tagName === 'TABLE' &&
      table.tBodies.length && next.tBodies.length) {
    const body = next.tBodies[0];
    while (body.firstChild) table.tBodies[0].appendChild(body.firstChild);
    next.remove();
  }
  while (part.firstChild) content.appendChild(part.firstChild);
}

async function nextContent(job) {
  // Template contents stay inert. Only the printing view should decode the
  // images, especially when the native app prints in a separate WebView.
  const content = document.createElement('template'), part = document.createElement('template').content;
  let units = 0, lines = 0, fragments = 0, markup = 0, images = 0;
  while (job.page && fragments < maxFragments) {
    const page = job.page, size = page.to - page.from, count = page.last - page.line + 1;
    // A fragment that cannot fit an empty batch is an error. An empty pull
    // after earlier batches signals completion and would truncate the output.
    if (size > maxUnits || count > maxLines) throw new Error('PDF source fragment too large');
    if (units + size > maxUnits || lines + count > maxLines) break;
    let result = job.pending;
    if (!result) {
      const raw = await job.read(page.from, size);
      if (raw.length !== size) throw new Error('Incomplete PDF source range');
      result = await job.worker.run({type:'page', id:1, print:true, number:job.number++, page, raw, maxMarkup}, job.read);
      job.check();
    }
    // Avoid loading many illustrated fragments simultaneously. A single
    // indivisible Markdown fragment can itself contain more than 12 images.
    const pictures = result.html.match(/<img\b/g)?.length ?? 0;
    if (fragments && (markup + result.html.length > maxMarkup || images + pictures > 12)) {
      job.pending = result;
      break;
    }
    job.pending = null;
    job.page = result.next;
    // Large blank ranges and link-definition-only fragments must not turn
    // into blank pages. An entirely empty document still prints one page.
    if (!result.html.trim()) continue;
    setPreviewHTML(part, result, job.base);
    appendFragment(content.content, part, page.prefix);
    images += pictures;
    units += size;
    lines += count;
    markup += result.html.length;
    fragments++;
  }
  return fragments || !job.printed ? content : null;
}

async function installPrintRoot(job, content) {
  const root = job.root = document.createElement('div');
  root.id = 'pdf-export-root';
  const preview = document.createElement('main');
  preview.id = 'preview';
  root.appendChild(preview);
  const stack = [{level:0, node:preview}];
  while (content.firstChild) {
    const child = content.firstChild;
    if (child.nodeType === Node.ELEMENT_NODE && /^H[1-6]$/.test(child.tagName)) {
      const level = Number(child.tagName[1]);
      while (stack.at(-1).level >= level) stack.pop();
      const section = document.createElement('section');
      section.className = 'pdf-section';
      stack.at(-1).node.appendChild(section);
      stack.push({level, node:section});
    }
    stack.at(-1).node.appendChild(child);
  }
  // Keep a parent heading, its introduction and its first subsection together.
  for (const section of Array.from(preview.querySelectorAll('.pdf-section')).reverse()) {
    const firstNested = Array.from(section.children).find(child => child.classList.contains('pdf-section'));
    if (!firstNested) continue;
    const intro = document.createElement('div');
    intro.className = 'pdf-section-intro';
    section.insertBefore(intro, section.firstChild);
    while (intro.nextSibling && intro.nextSibling !== firstNested) intro.appendChild(intro.nextSibling);
    intro.lastElementChild?.classList.add('pdf-keep-next');
    intro.appendChild(firstNested);
  }
  // Measure at the A4 printable width. Oversized sections must remain
  // splittable, otherwise Chromium can ignore keep-together rules inside.
  root.style.cssText = 'display:block;position:fixed;left:-10000px;top:0;width:calc(210mm - 1.34in)';
  preview.style.cssText = 'padding:0;overflow:visible;height:auto';
  document.body.appendChild(root);
  await Promise.all(Array.from(root.querySelectorAll('img'), image => {
    if (image.complete) return;
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        image.removeEventListener('load', done);
        image.removeEventListener('error', done);
        resolve();
      };
      const timer = setTimeout(done, 10000);
      image.addEventListener('load', done);
      image.addEventListener('error', done);
    });
  }));
  if (document.fonts?.ready) await document.fonts.ready;
  job.check();
  const measure = document.createElement('div');
  measure.style.height = 'calc(297mm - 1.34in)';
  root.appendChild(measure);
  const pageHeight = measure.getBoundingClientRect().height;
  measure.remove();
  for (const block of root.querySelectorAll('.pdf-section, .pdf-section-intro')) {
    block.classList.toggle('pdf-large', block.getBoundingClientRect().height > pageHeight);
  }
  root.removeAttribute('style');
  preview.removeAttribute('style');
}

function nativeHTML(content) {
  const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'), link => `<link rel="stylesheet" href="${link.href}">`).join('');
  return `<!doctype html><html><head><meta charset="utf-8">${links}<style>
    :root { color-scheme: light; --background:#fff; --foreground:#222; --surface:#f2f2f2; --accent:#1769aa; --border:#aaa;
      --syntax-green:#286b32; --syntax-cyan:#087c83; --syntax-blue:#2358a3; --syntax-yellow:#805e00; --syntax-orange:#a14909; --syntax-red:#aa2525; }
    html, body { height:auto; margin:0; background:#fff; color:#222; }
    #preview { display:block; height:auto; overflow:visible; padding:0; }
    #preview pre { white-space:pre-wrap; overflow-wrap:anywhere; }
  </style></head><body><main id="preview">${content.innerHTML}</main></body></html>`;
}

// One pull per completed native print. The visible preview may be hidden,
// stale or virtualized, so export owns an independent worker and edit version.
export function setupPDFExport({getSource, getText, getBase, isLarge, settled}) {
  let active;
  function finish(job) {
    if (job && active === job) {
      active = null;
      job.worker?.close();
      job.root?.remove();
    }
  }
  window.finishPDFExport = () => finish(active);
  window.beginPDFExport = async (forPrint = false) => {
    if (active) throw new Error('PDF export already in progress');
    const job = active = {forPrint, busy:true, number:0};
    try {
      await settled();
      if (active !== job) throw new Error('Cancelled');
      const source = job.source = getSource(), version = source?.version;
      job.text = source ? null : getText();
      job.base = getBase();
      job.check = () => {
        if (active !== job || getSource() !== source || source?.version !== version || getBase() !== job.base) {
          throw new Error('Document changed during PDF export');
        }
      };
      job.read = async (start, size) => {
        const text = source ? await source.read(start, size) : job.text.slice(start, start + size);
        job.check();
        if (size && !text.length) throw new Error('Incomplete PDF source range');
        return text;
      };
      job.worker = createPreviewWorker();
      job.page = await indexDocument(job, isLarge());
      job.check();
      job.busy = false;
      return true;
    } catch (error) {
      finish(job);
      throw error;
    }
  };
  window.nextPDFExport = async () => {
    const job = active;
    if (!job || job.busy) throw new Error('PDF export not ready');
    job.busy = true;
    try {
      job.check();
      job.root?.remove();
      job.root = null;
      const content = await nextContent(job);
      if (content && job.forPrint) await installPrintRoot(job, content.content);
      job.check();
      if (!job.source && job.text !== getText()) throw new Error('Document changed during PDF export');
      if (!content) {
        finish(job);
        return {done:true};
      }
      job.printed = true;
      return job.forPrint ? {done:false} : {done:false, html:nativeHTML(content)};
    } catch (error) {
      finish(job);
      throw error;
    } finally {
      job.busy = false;
    }
  };
}
