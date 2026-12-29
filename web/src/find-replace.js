// Both the foreground single-replacement command and the background bulk
// command use these tokens. Prefix/suffix tokens stay literal, as before.
function expand(token, match) {
  const group = token.slice(1);
  if (group === '$') return '$';
  if (group === '&') return match[0];
  if (group[0] === '<') return match.groups ? match.groups[group.slice(1, -1)] ?? '' : token;
  if (+group > 0 && +group < match.length) return match[+group] ?? '';
  if (group.length === 2 && +group[0] > 0 && +group[0] < match.length) return (match[+group[0]] ?? '') + group[1];
  return token;
}

export function compileReplacement(template, regex) {
  if (!regex || !template.includes('$')) return () => template;
  const tokens = template.split(/(\$(?:\$|&|\d{1,2}|<[^>]+>))/g);
  return match => {
    let value = tokens[0];
    for (let i = 1; i < tokens.length; i += 2) value += expand(tokens[i], match) + tokens[i + 1];
    return value;
  };
}

// One operation per worker. The caller provides successive logical document
// ranges. Only regexes require the entire input (anchors, lookarounds, etc.).
export function createFindOperation({pattern, width, replacement}) {
  const replace = replacement && compileReplacement(replacement.template, replacement.regex);
  const parts = [];
  let pairs = replace ? null : new Uint32Array(2048), used = 0, tail = '';

  function record(start, end) {
    // A disk source can outgrow a 32-bit text offset. Never wrap a match
    // onto the beginning of the document when replacing a distant result.
    if (used === pairs.length || (end > 0xffffffff && pairs instanceof Uint32Array)) {
      const PairArray = end > 0xffffffff ? Float64Array : Uint32Array;
      const next = new PairArray(used === pairs.length ? pairs.length * 2 : pairs.length);
      next.set(pairs);
      pairs = next;
    }
    pairs[used++] = start;
    pairs[used++] = end;
  }

  return function scan({text, start, last}) {
    const offset = width ? start - tail.length : 0;
    if (width) text = tail + text;
    else if (!last || parts.length) {
      parts.push(text);
      if (!last) return {more:true};
      text = parts.join('');
      parts.length = 0;
    }
    if (replacement?.hit) {
      // Expand only this regex match, with its original surrounding context.
      const {start, end} = replacement.hit;
      pattern.lastIndex = start;
      const match = pattern.exec(text);
      if (match?.index !== start || start + match[0].length !== end) throw new Error('Stale match');
      return {text:replace(match)};
    }

    let end = 0;
    const batch = [];
    for (const match of text.matchAll(pattern)) {
      if (replace) {
        batch.push(text.slice(end, match.index), replace(match));
        // Don't keep a million references to pieces of the original input.
        if (batch.length >= 8192) {
          parts.push(batch.join(''));
          batch.length = 0;
        }
      }
      end = match.index + match[0].length;
      if (!replace) record(offset + match.index, offset + end);
    }

    // A literal match can cross a read boundary. Keep the unmatched suffix
    // only. Never split a surrogate pair or reconsider an accepted match.
    let through = last ? text.length : Math.max(end, text.length - width + 1);
    if (through > end && through < text.length && /[\uDC00-\uDFFF]/.test(text[through])) through--;
    tail = text.slice(through);
    if (replace) {
      batch.push(text.slice(end, through));
      parts.push(batch.join(''));
    }
    if (!last) return {more:true};
    return replace ? {text:parts.join('')} : {matches:pairs.subarray(0, used)};
  };
}
