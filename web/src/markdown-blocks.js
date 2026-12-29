// Consume one quote marker at a time. Combining nested optional spaces
// and an HTML tag in a single expression can backtrack exponentially.
export function stripQuotes(line) {
  let quote = 0, prefix;
  while ((prefix = /^ {0,3}>[ \t]?/.exec(line))) {
    quote++;
    line = line.slice(prefix[0].length);
  }
  return {quote, line};
}

// Keep only a shared fence descriptor per line. Moving a cursor into the middle
// of a long code sample must never interpret its body as editable Markdown.
export function scanFence(line, open) {
  if (!open && !/`{3}|~{3}|\$\$/.test(line)) return null;
  if (open && !open.quote && !open.indent && !line.includes(open.char)) return open;
  const {quote, line:body} = stripQuotes(line);
  line = body;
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

// A small excerpt can still overflow the parser's stack (e.g. thousands of
// nested quotes on a single line). Avoid expensive recursion in either view.
export function excessiveNesting(text) {
  return /^(?:[ \t]*(?:>|[-+*][ \t]|\d{1,9}[.)][ \t])){64}/m.test(text);
}
