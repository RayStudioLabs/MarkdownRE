// A cheap structural pass, independent of the Markdown parser. Positions are
// UTF-16 offsets in LF-normalized source, just like Monaco's change events.
const targetLines = 72, maxLines = 144, targetChars = 8192;
export const maxPageChars = 24576;

function openingFence(line) {
  const match = /^ {0,3}(`{3,}|~{3,}|[$]{2,})(.*)$/.exec(line);
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
  if (match[1][0] === '$' && match[2].includes('$')) return null;
  return match[1];
}

function headingText(text) {
  return text.slice(0, 512).trim().replace(/[ \t]+#+[ \t]*$/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|~~|`+|\*)(.+?)\1/g, '$2');
}

const normalizeLabel = label => label.trim().replace(/\s+/g, ' ').toLowerCase();

// Feed complete lines, including the newline where present. Pages describe
// half-open contiguous source ranges. No text or syntax trees are kept per row.
export function createPageIndex() {
  const pages = [], headings = [], definitions = new Map();
  let offset = 0, line = 1, start = 0, first = 1;
  let fence, table, prefix = '', previous = '', previousStart = 0;
  function flush(end, last, extra) {
    if (end > start) {
      pages.push({from:start, to:end, line:first, last, ...(prefix ? {prefix} : {}), ...extra});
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
    const closes = fence && /^ {0,3}(`+|~+|\$+)[ \t]*$/.exec(value)?.[1]?.startsWith(fence.marker);

    if (fence && tight) splitFence(offset, line - 1);
    if (continued || more || raw.length > maxPageChars) {
      // An individual line can be megabytes long. Never send it through a
      // grammar, highlighter or giant DOM text node, even inside a fence.
      flush(offset, line - 1);
      while (start < end) {
        let stop = Math.min(end, start + maxPageChars);
        if (stop < end && /[\uD800-\uDBFF]/.test(raw[stop - offset - 1])) stop--;
        flush(stop, line, {literal:true});
        if (stop < end) first = line;
      }
      if (fence) fence.split = true;
      if (closes) fence = null;
      table = null;
    } else if (fence) {
      if (closes) {
        if (fence.split) splitFence(end, line, offset);
        fence = null;
      }
    } else {
      const marker = openingFence(value);
      const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(value);
      const delimiter = previous.includes('|') && value.includes('|') &&
        /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(value);
      const setext = previous.trim() && !table && /^ {0,3}(=+|-+)[ \t]*$/.exec(value);
      if (table && (!value.includes('|') || blank || marker || heading)) table = null;
      if (tight || (enough && (marker || heading))) {
        // A delimiter must stay with its header. Continued tables repeat the
        // header in the rendered view only, never in the saved Markdown.
        if ((delimiter || setext) && previousStart > start && end - previousStart <= maxPageChars) flush(previousStart, line - 2);
        else {
          flush(offset, line - 1);
          if (table && !delimiter) prefix = table;
        }
      }
      if (marker) {
        fence = {marker, start:offset, body:end, line, split:false};
      } else {
        if (delimiter && previous.length + value.length < 4096) table = previous + '\n' + raw;
        if (heading) headings.push({line, level:heading[1].length, title:headingText(heading[2] || '')});
        else if (setext && !/^ {0,3}(?:#|>|[-+*] |\d+[.)] )/.test(previous)) {
          headings.push({line:line-1, level:setext[1][0] === '=' ? 1 : 2, title:headingText(previous)});
        }
        // Only complete, single-line link definitions can be copied across
        // pages. Never inject arbitrary trailing Markdown as a definition.
        const def = /^ {0,3}\[([^\[\]^]{1,999})\]:[ \t]+(?:<[^<>\n]*>|[^\s<>]+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/.exec(value);
        if (def && value.length <= 4096) {
          const key = normalizeLabel(def[1]);
          if (!definitions.has(key)) definitions.set(key, {offset, text:value});
        }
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
    if (fence?.split) splitFence(offset, line - 1);
    else flush(offset, line - 1);
    return {pages, headings, definitions, length:offset};
  }
  return {push, finish, pages, definitions};
}

// Native reads can split lines anywhere. Retain at most one short incomplete
// line, even for a file with no line breaks at all.
export function streamIndex() {
  const index = createPageIndex();
  let carry = '', continued = false;
  function append(chunk, final = false) {
    const text = carry + chunk;
    let from = 0;
    while (from < text.length) {
      const lf = text.indexOf('\n', from);
      if (lf < 0 && !final) {
        if (text.length - from > maxPageChars) {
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

export function pageInput(page, raw, definitions) {
  if (page.literal) {
    const from = (page.bodyFrom ?? page.from) - page.from;
    const to = (page.bodyTo ?? page.to) - page.from;
    return {text:raw.slice(from, to), literal:true, offset:from};
  }
  let suffix = '';
  if (definitions.size && raw.includes('[')) {
    const used = new Set();
    for (const match of raw.matchAll(/\[([^\[\]\n]{1,999})\]/g)) {
      const key = normalizeLabel(match[1]);
      const def = definitions.get(key);
      if (!def || used.has(key) || (def.offset >= page.from && def.offset < page.to)) continue;
      used.add(key);
      if (suffix.length + def.text.length > 8192) break;
      suffix += '\n\n' + def.text;
    }
  }
  return {text:(page.prefix || '') + raw + suffix, literal:false, offset:-(page.prefix?.length || 0)};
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
