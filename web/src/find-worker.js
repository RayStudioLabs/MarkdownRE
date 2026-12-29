import {replaceMatches} from './find-replace.js';

// A find operation owns this worker until completion or cancellation. Literal
// searches carry only the unmatched tail across disk reads. Arbitrary regexes
// need the complete string (lookbehind, anchors and multiline matches).
let pairs = new Uint32Array(2048), used = 0, tail = '';
const parts = [];

self.onmessage = ({data}) => {
  const {pattern, width, start, last, replacement} = data;
  if (replacement) {
    self.postMessage({text:replaceMatches(data.text, pattern, replacement)});
    return;
  }
  let text = data.text;
  if (!width) {
    parts.push(text);
    if (last) text = parts.join('');
  } else text = tail + text;
  if (width || last) {
    const offset = width ? start - tail.length : 0;
    let end = 0;
    for (const match of text.matchAll(pattern)) {
      if (used === pairs.length) {
        const next = new Uint32Array(pairs.length * 2);
        next.set(pairs);
        pairs = next;
      }
      end = match.index + match[0].length;
      pairs[used++] = offset + match.index;
      pairs[used++] = offset + end;
    }
    if (width && !last) tail = text.slice(Math.max(end, text.length - width + 1));
  }
  if (last) self.postMessage({matches:pairs.subarray(0, used)}, [pairs.buffer]);
  else self.postMessage({more:true});
};
