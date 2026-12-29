import {excessiveNesting} from './markdown-blocks.js';
import {renderMarkdown} from './render.js';
import {applyPagePatch, checkPagePatch, DefinitionError, indexMarkdown, pageInput, streamIndex} from './preview-index.js';

let source = '', version = -1, index, stream;
const cache = new Map();
let cacheSize = 0;

function literal(text) {
  const safe = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return {html:'<pre class="preview-literal" data-source-line="1"><code>' + safe + '</code></pre>',
    spans:[{start:0, length:text.length, visible:0}]};
}

// A malformed or very deeply nested fragment should never abort indexing
// the remaining file. Use escaped source when the parser cannot finish.
async function render(text, print = false, hasReferences = false) {
  if (!excessiveNesting(text)) {
    try {
      let spans;
      const html = await renderMarkdown(text, print ? undefined : value => { spans = value; });
      return {html, spans};
    } catch { /* parser limit */ }
  }
  // The fallback must never expose the appended definitions as visible text.
  if (hasReferences) throw new DefinitionError('Cannot render Markdown references');
  return literal(text);
}

function sendIndex(id, print = false) {
  index.pages = index.pages.filter(page => !page.hidden);
  // The print producer only needs the next source range. Keep the index in
  // this worker and never copy a whole page list or outline into the window.
  if (print) self.postMessage({type:'index', id, next:index.pages[0]});
  else if (index.pages.length) self.postMessage({type:'index', id, pages:index.pages, headings:index.headings});
  else self.postMessage({type:'preview', id, html:'', spans:[]});
  index.headings = null;
}

// Keep only a few recently parsed fragments. Exact input, including synthetic
// table headers and link definitions, is the key. Edits elsewhere can reuse it.
async function renderPage(page, raw, print = false, references) {
  const input = pageInput(page, raw, index?.definitions ?? new Map(), references ?? (source || undefined));
  if (input.ranges) return input;
  const key = (input.literal ? 'l' : 'm') + input.text;
  let result = cache.get(key);
  if (result) {
    cache.delete(key);
    cache.set(key, result);
  } else {
    const hasReferences = input.text.length > raw.length + (page.prefix?.length ?? 0);
    const {html, spans} = input.literal ? literal(input.text) : await render(input.text, print, hasReferences);
    const size = key.length + html.length + (spans?.length ?? 0) * 24;
    result = {html, spans, size};
    cache.set(key, result);
    cacheSize += size;
    while (cache.size > 12 || cacheSize > 2_000_000) {
      const oldest = cache.keys().next().value;
      cacheSize -= cache.get(oldest).size;
      cache.delete(oldest);
    }
  }
  return {html:result.html, spans:result.spans, offset:input.offset,
    lineShift:page.line - 1 - (page.prefix ? 2 : 0) + (input.offset > 0 ? 1 : 0)};
}

self.onmessage = async ({data}) => {
  const {type, id, number} = data;
  try {
    if (type === 'chunk') {
      if (data.first) {
        version = id;
        source = '';
        stream = streamIndex({skipHeadings:data.print});
        index = stream.index;
      }
      if (data.last) {
        index = stream.append(data.text, true);
        stream = null;
        sendIndex(id, data.print);
      } else {
        stream.append(data.text);
        const page = index.pages.find(p => !p.hidden);
        if (data.first && !data.skipFirst && page) {
          // Show the first screen while the lightweight line index continues.
          const first = await renderPage(page, data.text.slice(page.from, page.to), false, data.text);
          self.postMessage({type:'first', id, ...first});
        } else self.postMessage({type:'next', id});
      }
    } else if (type === 'patch') {
      const patch = data.base === version && !stream && index && checkPagePatch(index.pages, data.plan, data.raw);
      if (!patch) {
        self.postMessage({type:'resync', id});
        return;
      }
      applyPagePatch(index, patch);
      version = id;
      self.postMessage({type:'patch', id, patch});
    } else if (type === 'document') {
      version = id;
      stream = null;
      if (data.changes) {
        for (const batch of data.changes) {
          // Each event uses offsets in the previous event's text. Its edits
          // are ordered right to left. Copy unchanged regions only once.
          let cursor = 0;
          const pieces = [];
          for (let i = batch.length - 1; i >= 0; i--) {
            const {rangeOffset, rangeLength, text} = batch[i];
            pieces.push(source.slice(cursor, rangeOffset), text);
            cursor = rangeOffset + rangeLength;
          }
          pieces.push(source.slice(cursor));
          source = pieces.join('');
        }
        if (source.length !== data.length) {
          self.postMessage({type:'resync', id});
          return;
        }
      } else {
        source = data.text;
      }
      if (data.large) {
        index = indexMarkdown(source);
        sendIndex(id);
      } else {
        index = null;
        cache.clear();
        cacheSize = 0;
        self.postMessage({type:'preview', id, ...await render(source)});
      }
    } else if (type === 'page') {
      const page = data.page ?? index.pages[number];
      if (id !== version && !data.page) throw new Error('Obsolete preview');
      const result = await renderPage(page, data.raw ?? source.slice(page.from, page.to), data.print, data.references);
      if (result.ranges) {
        self.postMessage({type:'definitions', id, number, ranges:result.ranges});
        return;
      }
      if (data.print && result.html.length > data.maxMarkup) throw new Error('PDF fragment too large');
      self.postMessage({type:'page', id, number, ...result, next:data.print ? index?.pages[number+1] : undefined});
    }
  } catch (error) {
    self.postMessage({type:'error', id, number, message:error.message, definition:error instanceof DefinitionError});
  }
};
