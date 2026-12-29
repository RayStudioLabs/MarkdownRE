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

export function replaceMatches(text, pattern, {template, regex}) {
  const replacement = compileReplacement(template, regex);
  const chunks = [], batch = [];
  let from = 0;
  // Never retain the match arrays. Compact the pieces periodically to avoid
  // a second million-entry array alongside the existing search positions.
  for (const match of text.matchAll(pattern)) {
    batch.push(text.slice(from, match.index), replacement(match));
    from = match.index + match[0].length;
    if (batch.length >= 8192) {
      chunks.push(batch.join(''));
      batch.length = 0;
    }
  }
  batch.push(text.slice(from));
  chunks.push(batch.join(''));
  return chunks.join('');
}
