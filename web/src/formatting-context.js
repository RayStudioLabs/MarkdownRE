import {activeFormats, formatMarkdown} from './formatting.js';

const maxLines = 128, maxChars = 8192;
const neighbors = 6;

// Keep only a shared fence descriptor per line. Moving a cursor into the middle
// of a long code sample must never interpret its body as editable Markdown.
function scanLine(line, open) {
  if (!open && !/`{3}|~{3}|\$\$/.test(line)) return null;
  if (open && !open.quote && !open.indent && !line.includes(open.char)) return open;
  let quote = 0, prefix;
  while ((prefix = /^ {0,3}>[ \t]?/.exec(line))) {
    quote++;
    line = line.slice(prefix[0].length);
  }
  if (open && (quote < open.quote || (open.indent && line.trim() && !line.startsWith(' '.repeat(open.indent))))) open = null;
  if (open) {
    if (quote > open.quote) return open;
    const close = /^ {0,3}(`{3,}|~{3,}|[$]{2,})[\t ]*$/.exec(line.slice(open.indent));
    return close && close[1][0] === open.char && close[1].length >= open.width ? {closed:open} : open;
  }
  const indent = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]{1,4}/.exec(line)?.[0].length || 0;
  const fence = /^ {0,3}(`{3,}|~{3,}|[$]{2,})/.exec(line.slice(indent));
  if (!fence) return null;
  const char = fence[1][0];
  if (char !== '~' && line.includes(char, indent + fence[0].length)) return null;
  return {char, width:fence[1].length, quote, indent, kind:char === '$' ? 'mathblock' : 'codeblock'};
}
function continuing(row) { return row?.closed ? null : row; }
function blockOf(row) { return row?.closed || row; }

function scanText(text) {
  const rows = [];
  for (let from = 0; ; ) {
    const end = text.indexOf('\n', from);
    rows.push(scanLine(text.slice(from, end < 0 ? text.length : end), continuing(rows.at(-1))));
    if (end < 0) return rows;
    from = end + 1;
  }
}

function modelLine(model, number) {
  const length = model.getLineLength(number);
  if (length <= maxChars) return model.getLineContent(number);
  // Reading the first columns avoids flattening a multi-megabyte line per key.
  return model.getValueInRange({startLineNumber:number, startColumn:1, endLineNumber:number, endColumn:257});
}

function updateRows(rows, model, changes) {
  if (!changes.length) return rows;
  // Monaco sends non-overlapping changes in descending order. Whole-file
  // replacements and pastes into an empty document already carry all the text.
  if (changes.length === 1 && changes[0].rangeOffset === 0 && changes[0].text.length === model.getValueLength()) {
    return scanText(changes[0].text);
  }
  const start = changes.at(-1).range.startLineNumber - 1;
  const oldEnd = changes[0].range.endLineNumber;
  const count = model.getLineCount(), end = oldEnd + count - rows.length;
  const previous = continuing(rows[oldEnd - 1]);
  if (end !== oldEnd) {
    if (end - start <= 1024) rows.splice(start, oldEnd - start, ...Array(end - start).fill(null));
    else rows = rows.slice(0, start).concat(Array(end - start).fill(null), rows.slice(oldEnd));
  }
  // For a single paste only the two edge lines can contain old text.
  // Read intervening lines from the event, avoiding a model lookup per row.
  const inserted = changes.length === 1 && end - start > 2 ? changes[0].text : '';
  let newline = inserted.indexOf('\n');
  for (let i = start; i < end; i++) {
    let line;
    if (inserted && i > start && i < end - 1) {
      const from = newline + 1;
      newline = inserted.indexOf('\n', from);
      line = inserted.slice(from, newline);
    } else line = modelLine(model, i + 1);
    rows[i] = scanLine(line, continuing(rows[i - 1]));
  }
  // Keep the suffix intact unless a changed delimiter affects its state.
  let incoming = continuing(rows[end - 1]);
  if (incoming === previous) return rows;
  // Editing the language label of a long fence leaves its body intact.
  if (end === start + 1 && incoming && previous && previous !== continuing(rows[start - 1]) &&
      ['char', 'width', 'quote', 'indent'].every(key => incoming[key] === previous[key])) {
    rows[start] = previous;
    return rows;
  }
  for (let i = end; i < count; i++) {
    const old = continuing(rows[i]);
    rows[i] = scanLine(modelLine(model, i + 1), incoming);
    incoming = continuing(rows[i]);
    if (incoming === old) break;
  }
  return rows;
}

// Expand to complete surrounding blocks when possible. Never remove a
// delimiter of a block cut in half by the excerpt boundary.
function bounds(model, rows, first, last) {
  const start = line => model.getOffsetAt({lineNumber:line, column:1});
  const end = line => start(line) + model.getLineLength(line);
  if (last - first >= maxLines || end(last) - start(first) > maxChars) return;
  if (rows.length <= maxLines && model.getValueLength() <= maxChars) return [1, rows.length];
  const before = blockOf(rows[first - 1]), after = blockOf(rows[last - 1]);
  if (before || after) {
    if (before !== after) return;
    while (first > 1 && rows[first - 2] === before && last - first < maxLines) first--;
    while (last < rows.length && blockOf(rows[last]) === after && last - first < maxLines) last++;
    if (last - first >= maxLines || end(last) - start(first) > maxChars || !rows[last - 1].closed) return;
    return [first, last];
  }

  // A table command must not remove just the first few rows of a table.
  if (model.getLineContent(first).includes('|')) {
    const pipe = n => model.getLineLength(n) > maxChars || model.getLineContent(n).includes('|');
    while (first > 1 && !rows[first - 2] && pipe(first - 1)) {
      if (last - first + 1 >= maxLines || end(last) - start(first - 1) > maxChars) return;
      first--;
    }
    while (last < rows.length && !rows[last] && pipe(last + 1)) {
      if (last - first + 1 >= maxLines || end(last + 1) - start(first) > maxChars) return;
      last++;
    }
  }
  const left = Math.max(1, first - neighbors), right = Math.min(rows.length, last + neighbors);
  while (first > left && !rows[first - 2] && last - first + 1 < maxLines && end(last) - start(first - 1) <= maxChars) first--;
  while (last < right && !rows[last] && last - first + 1 < maxLines && end(last + 1) - start(first) <= maxChars) last++;
  return [first, last];
}

export function createFormatter(model, text) {
  let rows = scanText(text), cache;
  model.onDidChangeContent(event => {
    cache = null;
    rows = updateRows(rows, model, event.changes);
  });

  function excerpt(selection) {
    const {startLineNumber:first, endLineNumber:last} = selection;
    if (!cache || first !== cache.first || last !== cache.last) {
      const range = bounds(model, rows, first, last);
      if (!range) { cache = {first, last}; return; }
      const [from, to] = range;
      const base = model.getOffsetAt({lineNumber:from, column:1});
      const text = model.getValueInRange({startLineNumber:from, startColumn:1, endLineNumber:to, endColumn:model.getLineLength(to) + 1});
      cache = {first, last, base, text};
    }
    const {base, text} = cache;
    if (base === undefined) return;
    const start = model.getOffsetAt({lineNumber:first, column:selection.startColumn}) - base;
    const end = model.getOffsetAt({lineNumber:last, column:selection.endColumn}) - base;
    return {base, text, start, end};
  }

  return {
    available(selection) { return !!excerpt(selection); },
    active(selection) {
      const context = excerpt(selection);
      if (context) return activeFormats(context.text, context.start, context.end);
      const block = blockOf(rows[selection.startLineNumber - 1]);
      return new Set(block && block === blockOf(rows[selection.endLineNumber - 1]) ? [block.kind] : []);
    },
    edit(selection, kind, labels) {
      const context = excerpt(selection);
      if (!context) return null;
      const {base, text, start, end} = context;
      const edit = formatMarkdown(text, start, end, kind, labels);
      if (!edit) return null;
      return {from:base + edit.from, to:base + edit.to, text:edit.text, start:base + edit.start, end:base + edit.end};
    },
  };
}
