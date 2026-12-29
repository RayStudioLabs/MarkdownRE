// Monaco offsets and String.length are both UTF-16 code units.
export function isLargeDocument(length, lineCount) {
  return length >= 192 * 1024 || lineCount >= 3000;
}

export function isLargeText(text) {
  if (isLargeDocument(text.length, 1)) return true;
  let lines = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    if (isLargeDocument(text.length, ++lines)) return true;
  }
  return false;
}
