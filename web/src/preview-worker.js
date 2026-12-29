import {renderMarkdown} from './render.js';
import {indexMarkdown, pageInput} from './preview-index.js';

let source = '', version = -1, index;
const cache = new Map();
let cacheSize = 0;

// Keep only a few recently parsed fragments. Exact input, including synthetic
// table headers and link definitions, is the key. Edits elsewhere can reuse it.
async function renderPage(page, raw) {
  const input = pageInput(page, raw, index.definitions);
  const key = (input.literal ? 'l' : 'm') + input.text;
  let result = cache.get(key);
  if (result) {
    cache.delete(key);
    cache.set(key, result);
  } else {
    let html, spans;
    if (input.literal) {
      const safe = input.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      html = '<pre class="preview-literal" data-source-line="1"><code>' + safe + '</code></pre>';
      spans = [{start:0, length:input.text.length, visible:0}];
    } else {
      html = await renderMarkdown(input.text, value => { spans = value; });
    }
    const size = key.length + html.length + spans.length * 24;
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
    if (type === 'document') {
      version = id;
      if (data.changes) {
        for (const {rangeOffset, rangeLength, text} of data.changes) {
          source = source.slice(0, rangeOffset) + text + source.slice(rangeOffset + rangeLength);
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
        self.postMessage({type:'index', id, pages:index.pages, headings:index.headings});
      } else {
        index = null;
        cache.clear();
        cacheSize = 0;
        let spans;
        const html = await renderMarkdown(source, result => { spans = result; });
        self.postMessage({type:'preview', id, html, spans});
      }
    } else if (type === 'page' && id === version) {
      const page = index.pages[number];
      const result = await renderPage(page, source.slice(page.from, page.to));
      self.postMessage({type:'page', id, number, ...result});
    }
  } catch (error) {
    self.postMessage({type:'error', id, number, message:error.message});
  }
};
