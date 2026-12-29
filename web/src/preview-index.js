import {unified} from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import {excessiveNesting, scanFence, stripQuotes} from './markdown-blocks.js';

// A cheap structural pass, independent of the Markdown parser. Positions are
// UTF-16 offsets in LF-normalized source, just like Monaco's change events.
const targetLines = 72, maxLines = 144, targetChars = 8192;
export const maxPageChars = 24576;

// The index outlives each 256 Ki-unit disk read. Substrings can otherwise
// pin the entire original chunk for the lifetime of a single short heading.
const copyText = value => value.split('').join('');

function htmlBlock(value) {
  if (!value.includes('<')) return null;
  const {line} = stripQuotes(value);
  const start = /^(?: {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})? {0,3}<(!--|(?:script|template|style|textarea|pre)(?=[ \t>]|$))/i.exec(line);
  if (!start) return null;
  const tag = start[1].toLowerCase();
  const close = tag === '!--' ? /-->/ : new RegExp('</' + tag + '[ \\t]*>', 'i');
  if (close.test(value)) return null;
  return {close, hidden:['!--','script','template'].includes(tag)};
}

function headingText(text) {
  return text.slice(0, 512).trim().replace(/[ \t]+#+[ \t]*$/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|~~|`+|\*)(.+?)\1/g, '$2');
}

// Match mdast identifiers, including Unicode case folding.
const normalizeLabel = label => label.replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase().toLowerCase();
const definitionStart = /^ {0,3}\[([^\[\]^]{1,999})\]:[ \t]+/;
const definition = /^ {0,3}\[([^\[\]^]{1,999})\]:[ \t]+(?:<[^<>\n]*>|[^\s<>]+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/;
export const maxDefinitionChars = 128 * 1024, maxPageMarkup = 4 * 1024 * 1024;
export class DefinitionError extends Error {}

// Keep ordinary URLs on the cheap line-indexing path. For ambiguous
// punctuation, let the same Markdown grammar used for rendering decide
// whether this is a definition before hiding it or copying it elsewhere.
let referenceParser;
function parseReferences(text) {
  referenceParser ||= unified().use(remarkParse).use(remarkGfm).use(remarkMath);
  return referenceParser.parse(text);
}
function validDefinition(line) {
  const match = definition.exec(line);
  if (!match || !normalizeLabel(match[1])) return null;
  if (/^ {0,3}\[[^\\\]]+\]:[ \t]+[^()<>\s\\\x00-\x1f\x7f]+[ \t]*$/.test(line)) return match;
  try {
    const {children} = parseReferences(line);
    return children.length === 1 && children[0].type === 'definition' ? match : null;
  } catch { return null; }
}

// Parse one bounded fragment with tiny placeholder destinations. A string
// like [see] may be code, an inline link or the caption of [see][other].
// Count only real references before requesting and expanding their URLs.
function usedReferences(body, definitions) {
  const candidates = new Map();
  for (const match of body.matchAll(/\[([^\[\]\n]{1,999})\]/g)) {
    const label = normalizeLabel(match[1]);
    if (definitions.has(labelKey(label))) candidates.set(label, match[0]);
  }
  if (!candidates.size || excessiveNesting(body)) return [];
  let prefix = '';
  for (const token of candidates.values()) prefix += token + ': <>\n';
  const labels = [];
  function visit(node) {
    if ((node.type === 'linkReference' || node.type === 'imageReference') && candidates.has(node.identifier)) {
      labels.push(node.identifier);
    }
    if (node.children) for (const child of node.children) visit(child);
  }
  try { visit(parseReferences(prefix + '\n' + body)); }
  catch { throw new DefinitionError('Cannot read Markdown references'); }
  return labels;
}

// Store short identifiers directly. A long label can occupy almost an entire
// line, so keep only a lookup key and check the actual label after reading.
// Colliding keys retain every candidate in source order.
function labelKey(label) {
  if (label.length <= 24) return label;
  let hash = 0;
  for (let i = 0; i < label.length; i++) hash = (Math.imul(hash, 31) + label.charCodeAt(i)) | 0;
  return hash;
}

// Feed complete lines, including the newline where present. Pages describe
// half-open contiguous source ranges. No text or syntax trees are kept per row.
export function createPageIndex({skipHeadings = false} = {}) {
  const pages = [], headings = [], definitions = new Map();
  let offset = 0, line = 1, start = 0, first = 1, contextLine = 0;
  let fence, html, table, prefix = '', previous = '', previousStart = 0;
  // A definition cannot interrupt a paragraph, even across a page break.
  let canDefine = true;
  function rememberDefinition(label, length) {
    contextLine = line;
    const key = labelKey(normalizeLabel(label)), existing = definitions.get(key);
    const range = {offset, length};
    if (!existing) definitions.set(typeof key === 'string' ? copyText(key) : key, range);
    else if (typeof key === 'number') (existing.more ??= []).push(range);
  }
  function flush(end, last, extra) {
    if (end > start) {
      pages.push({from:start, to:end, line:first, last, ...(prefix ? {prefix} : {}),
        ...(contextLine >= first ? {context:true} : {}), ...extra});
      start = end;
      first = last + 1;
      prefix = '';
    }
  }
  function splitFence(end, last, closing = end) {
    if (start < fence.start) flush(fence.start, fence.line - 1);
    flush(end, last, {literal:true, bodyFrom:Math.max(fence.body, start), bodyTo:closing});
    fence.split = true;
  }
  function push(raw, continued = false, more = false) {
    const end = offset + raw.length;
    const value = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    const blank = !value.trim();
    const tight = line - first >= maxLines || end - start > maxPageChars;
    const enough = line - first >= targetLines || offset - start >= targetChars;
    const marker = html || continued ? null : scanFence(value, fence?.marker);
    // A page that can affect parsing outside its own bounds must not be
    // reindexed in isolation. Remember the line because flush can move the
    // previous line (a table or Setext header) onto the following page.
    if (marker || fence || table || continued || more || raw.length > maxPageChars) contextLine = line;
    if (fence && !continued && marker !== fence.marker && !marker?.closed) {
      // An outdent or the end of a quote can close its contained block.
      if (fence.split) splitFence(offset, line - 1);
      fence = null;
    }
    if (!html && !fence && !marker && !continued) {
      html = htmlBlock(value);
      if (html) {
        flush(offset, line - 1);
        table = null;
      }
    }
    if (html) {
      contextLine = line;
      // Never feed part of a comment, script or literal HTML body back to
      // Markdown as a fresh document. A hidden range costs no viewport space.
      const close = html.close.exec(value);
      const suffix = close && raw.slice(close.index + close[0].length);
      const to = suffix?.trim() ? end - suffix.length : end;
      const boundary = {hidden:html.hidden, literal:!html.hidden};
      if (tight && start < offset) {
        flush(offset, line - 1, boundary);
        html.split = true;
      }
      while (to - start > maxPageChars) {
        let stop = start + maxPageChars;
        if (/[\uD800-\uDBFF]/.test(raw[stop - offset - 1])) stop--;
        flush(stop, line, boundary);
        first = line;
        html.split = true;
      }
      if (close || more) {
        flush(to, line, html.hidden || html.split || more ? boundary : {});
        if (close) html = null;
        else html.split = true;
      }
      previous = '';
      canDefine = true;
      offset = to;
      if (to < end) {
        first = line;
        push(suffix, false, more);
      } else if (more) first = line;
      else line++;
      return;
    }
    const closes = marker?.closed;
    if (fence && (tight || continued || more)) splitFence(offset, line - 1);
    if (continued || more || raw.length > maxPageChars) {
      // A complete definition may itself span several display fragments.
      // Keep it hidden, or mark an oversized candidate so referring pages
      // fail explicitly instead of silently dropping a link.
      const candidate = canDefine && !continued && !fence && definitionStart.exec(value);
      const oversized = candidate && (more || value.length > maxDefinitionChars);
      const hidden = candidate && !oversized && validDefinition(value);
      canDefine = !!hidden || !!closes;
      if (hidden || oversized) rememberDefinition(candidate[1], oversized ? null : value.length);
      // An individual line can be megabytes long. Never send it through a
      // grammar, highlighter or giant DOM text node, even inside a fence.
      flush(offset, line - 1);
      while (start < end) {
        let stop = Math.min(end, start + maxPageChars);
        if (stop < end && /[\uD800-\uDBFF]/.test(raw[stop - offset - 1])) stop--;
        flush(stop, line, hidden ? {hidden:true} : {literal:true});
        if (stop < end) first = line;
      }
      if (!fence && marker && !closes) fence = {marker, start:offset, body:end, line};
      if (fence) fence.split = true;
      if (closes) fence = null;
      table = null;
    } else if (fence) {
      canDefine = !!closes;
      if (closes) {
        if (fence.split) splitFence(end, line, offset);
        fence = null;
      }
    } else {
      const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(value);
      const delimiter = previous.includes('|') && value.includes('|') &&
        /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/.test(value.trimEnd());
      const setext = previous.trim() && !table && /^ {0,3}(=+|-+)[ \t]*$/.exec(value);
      const continuation = !canDefine && definitionStart.test(value);
      if (delimiter || setext || continuation) contextLine = line;
      if (table && (!value.includes('|') || blank || marker || heading)) table = null;
      if (tight || (enough && (marker || heading))) {
        // A delimiter must stay with its header. Continued tables repeat the
        // header in the rendered view only, never in the saved Markdown.
        if ((delimiter || setext || continuation) && previousStart > start && end - previousStart <= maxPageChars) flush(previousStart, line - 2);
        else {
          flush(offset, line - 1);
          if (table && !delimiter) prefix = table;
        }
      }
      if (marker) {
        fence = {marker, start:offset, body:end, line, split:false};
      } else {
        if (delimiter && previous.length + value.length < 4096) table = copyText(previous + '\n' + raw);
        if (heading && !skipHeadings) headings.push({line, level:heading[1].length, title:copyText(headingText(heading[2] || ''))});
        else if (!skipHeadings && setext && !/^ {0,3}(?:#|>|[-+*] |\d+[.)] )/.test(previous)) {
          headings.push({line:line-1, level:setext[1][0] === '=' ? 1 : 2, title:copyText(headingText(previous))});
        }
        // At a forced split, a line inside a paragraph can look like a
        // definition to the fragment parser. Keep its text visible there.
        if (continuation && start === offset) flush(end, line, {literal:true});
        // Record complete, single-line definitions by UTF-16 range only.
        const def = canDefine && validDefinition(value);
        if (def) rememberDefinition(def[1], value.length);
        canDefine = !!(def || blank || heading || setext || /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(value));
        if (enough && blank) flush(end, line);
      }
    }
    previous = fence || continued || more || raw.length > maxPageChars ? '' : value;
    previousStart = offset;
    offset = end;
    if (more) first = line;
    else line++;
  }
  function finish() {
    if (html) flush(offset, line - 1, {hidden:html.hidden, literal:!html.hidden && !!html.split});
    else if (fence?.split) splitFence(offset, line - 1);
    else flush(offset, line - 1);
    return {pages, headings, definitions, length:offset};
  }
  return {push, finish, pages, definitions};
}

// Native reads can split lines anywhere. Retain at most one short incomplete
// line, even for a file with no line breaks at all.
export function streamIndex(options) {
  const index = createPageIndex(options);
  let carry = '', continued = false;
  function append(chunk, final = false) {
    const text = carry + chunk;
    let from = 0;
    while (from < text.length) {
      const lf = text.indexOf('\n', from);
      if (lf < 0 && !final) {
        const size = text.length - from;
        if (size > maxPageChars && (continued || size > maxDefinitionChars || !definitionStart.test(text.slice(from)))) {
          index.push(text.slice(from), continued, true);
          continued = true;
          from = text.length;
        }
        break;
      }
      const to = lf < 0 ? text.length : lf + 1;
      index.push(text.slice(from, to), continued);
      continued = false;
      from = to;
    }
    carry = text.slice(from);
    if (final) return index.finish();
  }
  return {append, index};
}

export function indexMarkdown(text) {
  return streamIndex().append(text, true);
}

const independent = page => !(page.context || page.literal || page.hidden || page.prefix);

// Re-read one edited page with at most one unchanged page on each side.
// Those neighbors let the normal indexer check the real split points, even
// when the first or last line of a page is changed into a heading.
export function planPagePatch(pages, changes, oldLength, length) {
  if (!pages.length || !changes?.length) return;
  const number = atOrBefore(pages, changes[0].start, p => p.from);
  const page = pages[number];
  let delta = 0;
  for (const change of changes) {
    // Each event is relative to the result of the preceding event.
    if (change.start < page.from || change.end > page.to + delta) return;
    delta += change.delta;
  }
  const size = page.to - page.from + delta;
  if (size <= 0 || size > maxPageChars || oldLength + delta !== length) return;
  const first = Math.max(0, number - 1), last = Math.min(pages.length - 1, number + 1);
  for (let i = first; i <= last; i++) {
    if (!independent(pages[i])) return;
    // Hidden HTML can leave gaps in the visible index.
    if (i > first && (pages[i-1].to !== pages[i].from || pages[i-1].last + 1 !== pages[i].line)) return;
  }
  const from = pages[first].from, to = pages[last].to + delta;
  if ((number === 0 && from !== 0) || (number === pages.length - 1 && to !== length)) return;
  return {number, first, last, from, to, delta};
}

export function checkPagePatch(pages, plan, raw) {
  const {number, first, last, from, to, delta} = plan;
  if (raw.length !== to - from) return;
  const local = indexMarkdown(raw), shift = pages[first].line - 1;
  if (local.pages.length !== last - first + 1) return;
  for (let i = first; i <= last; i++) {
    const old = pages[i], next = local.pages[i - first];
    if (!independent(next) || next.line + shift !== old.line || next.last + shift !== old.last ||
        next.from + from !== old.from + (i > number ? delta : 0) ||
        next.to + from !== old.to + (i >= number ? delta : 0)) return;
  }
  const page = pages[number];
  const headings = local.headings.map(h => ({...h, line:h.line + shift}))
    .filter(h => h.line >= page.line && h.line <= page.last);
  return {number, delta, headings};
}

// The worker owns definitions, the view owns the outline. Applying the same
// delta in both places keeps large heading and page lists off the message bus.
export function applyPagePatch(index, {number, delta, headings}) {
  const page = index.pages[number];
  if (delta) {
    if (index.definitions) {
      index.length += delta;
      for (const def of index.definitions.values()) {
        if (def.offset >= page.to) def.offset += delta;
        if (def.more) for (const other of def.more) if (other.offset >= page.to) other.offset += delta;
      }
    }
    page.to += delta;
    for (let i = number + 1; i < index.pages.length; i++) {
      const next = index.pages[i];
      next.from += delta;
      next.to += delta;
      if (next.bodyFrom != null) next.bodyFrom += delta;
      if (next.bodyTo != null) next.bodyTo += delta;
    }
  }
  const list = index.headings;
  if (list) {
    const start = list.length && list[0].line < page.line ? atOrBefore(list, page.line - 1, h => h.line) + 1 : 0;
    let end = start;
    while (end < list.length && list[end].line <= page.last) end++;
    list.splice(start, end - start, ...headings);
  }
}

// Read nearby definitions together, preserving line boundaries and excluding
// unrelated source from the Markdown passed to the parser. Each group is
// awaited before the next read, including when a page spans many disk pieces.
export async function readDefinitions(ranges, read) {
  const lines = [];
  for (let i = 0; i < ranges.length;) {
    const start = ranges[i].offset;
    let end = start + ranges[i].length, j = i + 1;
    while (j < ranges.length && ranges[j].offset <= end + 2 &&
        ranges[j].offset + ranges[j].length - start <= 32 * 1024) {
      end = ranges[j].offset + ranges[j].length;
      j++;
    }
    const text = await read(start, end - start);
    if (text.length !== end - start) throw new DefinitionError('Incomplete Markdown reference range');
    for (; i < j; i++) {
      const from = ranges[i].offset - start;
      lines.push(text.slice(from, from + ranges[i].length));
    }
  }
  return lines;
}

export function pageInput(page, raw, definitions, supplied) {
  if (page.hidden) return {text:'', literal:false, offset:0};
  if (page.literal) {
    const from = (page.bodyFrom ?? page.from) - page.from;
    const to = (page.bodyTo ?? page.to) - page.from;
    return {text:raw.slice(from, to), literal:true, offset:from};
  }
  const body = (page.prefix || '') + raw;
  let suffix = '';
  if (definitions.size && body.includes('[')) {
    const labels = new Set(), keys = new Map(), ranges = [];
    let size = 0, expansion = 0;
    function add({offset, length}) {
      if (offset >= page.from && offset < page.to) return;
      if (length == null || size + length + 2 > maxDefinitionChars) {
        throw new DefinitionError('Markdown references exceed the per-page limit');
      }
      size += length + 2;
      ranges.push({offset, length});
    }
    for (const label of usedReferences(body, definitions)) {
      const key = labelKey(label);
      const def = definitions.get(key);
      if (!def) continue;
      labels.add(label);
      if (!keys.has(key)) {
        add(def);
        let longest = def.length;
        if (def.more) for (const other of def.more) {
          add(other);
          longest = Math.max(longest, other.length);
        }
        keys.set(key, longest);
      }
      // Repeating a short reference to a long URL can expand a single page
      // into hundreds of megabytes before the HTML serializer returns.
      expansion += keys.get(key);
      if (expansion > maxPageMarkup) throw new DefinitionError('Markdown link expansion exceeds the per-page limit');
    }
    ranges.sort((a, b) => a.offset - b.offset);
    // In-memory previews can slice their current source. Disk-backed previews
    // and printing first return a read plan, then receive only those lines.
    if (ranges.length && supplied == null) return {ranges};
    for (const [i, {offset, length}] of ranges.entries()) {
      const line = typeof supplied === 'string' ? supplied.slice(offset, offset + length) : supplied[i];
      const match = line?.length === length && !line.includes('\n') && validDefinition(line);
      if (!match) throw new DefinitionError('Invalid Markdown reference range');
      const label = normalizeLabel(match[1]);
      if (!keys.has(labelKey(label))) throw new DefinitionError('Stale Markdown reference range');
      if (labels.delete(label)) suffix += '\n\n' + line;
    }
  }
  return {text:body + suffix, literal:false, offset:-(page.prefix?.length || 0)};
}

export function atOrBefore(values, target, read = value => value) {
  let lo = 0, hi = values.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (read(values[mid]) <= target) lo = mid;
    else hi = mid;
  }
  return lo;
}
