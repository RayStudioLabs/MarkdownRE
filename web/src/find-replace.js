import {isLargeDocument} from './document-size.js';

// Global engines can report a zero-width \B between the surrogate halves of
// e.g. "a😀b". Such an offset cannot be edited or read from a UTF-16 cache.
// Advance to the next scalar and resume, just as for a valid empty match.
export function* scalarMatches(text, pattern, from = 0) {
  if (!pattern.global) throw new Error('Global pattern required');
  const regex = new RegExp(pattern);
  const low = offset => (text.charCodeAt(offset) & 0xfc00) === 0xdc00;
  regex.lastIndex = from;
  for (let match; (match = regex.exec(text));) {
    if (low(match.index)) {
      regex.lastIndex = match.index + 1;
      continue;
    }
    if (low(regex.lastIndex)) throw new Error('Invalid match boundary');
    yield match;
    if (!match[0].length) regex.lastIndex += text.codePointAt(regex.lastIndex) > 0xffff ? 2 : 1;
  }
}

// Replacement tokens are shared by Monaco and the disk-backed worker. A
// capture in the latter can be a pair of offsets much larger than a page.
// Prefix/suffix tokens stay literal, as before.
export function replacementParts(template, regex) {
  if (!regex || !template.includes('$')) return function* () { yield template; };
  const parts = template.split(/\$(\$|&|\d{1,2}|<[^>]+>)/g);
  return function* (match) {
    if (parts[0]) yield parts[0];
    for (let i = 1; i < parts.length; i += 2) {
      const group = parts[i];
      if (group === '$') yield '$';
      else if (group === '&') yield match[0];
      else if (group[0] === '<' && match.groups) yield match.groups[group.slice(1, -1)] ?? '';
      else if (+group > 0 && +group < match.length) yield match[+group] ?? '';
      else if (group.length === 2 && +group[0] > 0 && +group[0] < match.length) {
        yield match[+group[0]] ?? '';
        yield group[1];
      } else yield '$' + group;
      if (parts[i + 1]) yield parts[i + 1];
    }
  };
}

// Small editors retain their normal undo stack. Hold at most one ordinary
// document's output, switching to the same append protocol before it grows
// into a long file. Matching and expansion stay in the worker.
export function bufferedReplacement(length, lines, publish, beginDisk) {
  const chunks = [];
  let disk, cancelled = false;
  return {
    async append(text) {
      if (cancelled) throw new Error('Cancelled');
      if (disk) return disk.append(text);
      length += text.length;
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n',i+1)) lines++;
      if (!isLargeDocument(length,lines)) {
        chunks.push(text);
        return;
      }
      disk = beginDisk();
      for (const chunk of chunks) await disk.append(chunk);
      chunks.length = 0;
      await disk.append(text);
    },
    commit() {
      if (cancelled) throw new Error('Cancelled');
      if (disk) return disk.commit();
      const text = chunks.join('');
      chunks.length = 0;
      publish(text);
      return text.length;
    },
    abort() {
      cancelled = true;
      chunks.length = 0;
      disk?.abort();
    }
  };
}
