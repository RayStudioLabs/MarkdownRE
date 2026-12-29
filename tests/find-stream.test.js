import test from 'node:test';
import assert from 'node:assert/strict';
import {createFindOperation} from '../web/src/find-operation.js';
import {requestPage, pageSize} from '../web/src/find-index.js';

function execute(options, read, write, size) {
  const operation = createFindOperation(options, size);
  let input;
  for (;;) {
    const {done, value} = operation.next(input);
    if (done) return value;
    input = undefined;
    if (value.type === 'read') {
      const {start,length} = value;
      assert.ok(start >= 0 && length > 0 && length <= 262144 && start + length <= options.length);
      input = read(start, length);
    } else {
      assert.equal(value.type, 'write');
      assert.ok(value.text.length > 0 && value.text.length <= 65536);
      assert.doesNotMatch(value.text, /[\r]|^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      write(value.text);
    }
  }
}

// A sticky native reference also covers engines that return \B between
// surrogate halves during a global search. Only scalar offsets are editable.
function native(text, pattern, template) {
  const sticky = new RegExp(pattern.source, pattern.flags.replace('g','y'));
  const pairs = [];
  let pos = 0, copied = 0, output = '';
  while (pos <= text.length) {
    sticky.lastIndex = pos;
    const match = sticky.exec(text);
    if (match) {
      const end = sticky.lastIndex;
      pairs.push(pos,end);
      sticky.lastIndex = pos;
      const expanded = text.replace(sticky, template);
      output += expanded.slice(copied, expanded.length - (text.length - end));
      copied = end;
      if (pos < end) { pos = end; continue; }
    }
    pos += text.codePointAt(pos) > 0xffff ? 2 : 1;
  }
  return {pairs, output:output + text.slice(copied)};
}

function compare(text, pattern, size) {
  const read = (start, length) => {
    if (/[\uDC00-\uDFFF]/.test(text[start])) return null;
    let end = start + length;
    if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
    return text.slice(start,end);
  };
  const options = {pattern, length:text.length};
  const index = execute(options, read, null, size);
  const template = '$&|$1|$2|$3|$<n>$$';
  const {pairs,output} = native(text, pattern, template);
  const label = pattern + ' / block ' + size + ' ' + JSON.stringify(text.slice(0,80));
  assert.deepEqual([...index.pairs], pairs, label);
  let actual = '';
  execute({...options, replacement:{template, regex:true}}, read, chunk => { actual += chunk; }, size);
  assert.equal(actual, output, label);
}

test('bounded windows and unbounded fallback agree with native RegExp on randomized input', () => {
  let seed = 123456789;
  function random(n) {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    return seed % n;
  }
  const pick = list => list[random(list.length)];
  const letters = [...'aaaAbc中😀\n\n2 ſKks-\u2028\u2029'];
  const atoms = ['a','b','.','\\s','\\p{Letter}','😀','[aàkſ]','[\\s\\S]','[^\\n]','[^a]','\\n',
    '\\w','\\u{1f600}','\\d','\\W','(?:a|b|😀)','(?:a|\\n)','(a)','(a?b)','(a|ab)','(a|)','(?:ab)','(a|b|\\n)'];
  const assertions = ['','','^','$','\\B','\\b','(?<=a)','(?=.)','(?<!a)','(?!b)','(?=(a))',
    '(?<=(.)\\1)','(?<=([a-z]+))','(?<=\\s*)','(?<=\\n)','(?<=.{0,3})','(?=a$)','(?!a\\n)','(?=(.*))'];
  const suffixes = ['','','?','*','+','*?','+?','??','{2,4}','{1,}','{1,3}?','{0,2}','{0}'];
  const term = () => pick(assertions) + pick(atoms) + pick(suffixes);
  for (const size of [2, 32]) compare('a😀b😀 c', /\B/gimu, size);
  for (let i = 0; i < 1000; i++) {
    const text = Array.from({length:8 + random(26)}, () => pick(letters)).join('');
    let source = term() + (random(3) ? term() : '');
    if (!random(4)) source += '|' + term();
    if (!random(3)) source = '(?<n>' + source + ')' + pick(['\\k<n>','\\1','(?=.)','\\k<n>?']);
    compare(text, new RegExp(source,pick(['gmu','gimu','gu','giu'])), 2 + random(17));
  }
});

test('long captures, lookbehind, reverse matching and backreferences span evicted pages', () => {
  const words = '😀abc中'.repeat(500);
  const pair = '前文BEGIN' + words + '\n' + words.toUpperCase() + 'END结尾';
  for (const pattern of [
    /(?<n>BEGIN[\s\S]+?END)/gmu, /(?<=前文)BEGIN([\s\S]+)END(?=结尾)/gmu,
    /(?<=前文BEGIN[\s\S]*END)结尾/gmu, /(?<n>.+)\n\k<n>/gimu,
    /(?<=([a-z]+)(中))\n/gmu, /(?<![^\n]+)\S+/gu, /(?<=\n)(?:😀ABC中){300,500}/gu,
    /(?=(?:BEGIN|END))/gmu, /(?<=BEGIN)(?=😀)/gu, /(?:😀abc中)+/gmu, /(😀|[a-z]|中)+/gmu
  ]) compare(pair, pattern, 127);
});

test('dense matches retain one page and sparse anchors, with exact forward and reverse seeks', () => {
  const count = process.env.MARKDOWNRE_FIND_STRESS === '1' ? 10000000 : 1000000;
  const length = count * 3;
  const options = {pattern:/(?<n>x)(9)/gimu, length};
  let reads = 0, maxRead = 0, maxWrite = 0;
  const source = (start, length) => {
    reads++;
    maxRead = Math.max(maxRead, length);
    const offset = start % 3;
    return 'x9 '.repeat(Math.ceil((length + offset)/3)).slice(offset,offset + length);
  };
  const index = execute({...options, anchor:619999}, source);
  assert.equal(index.count, count);
  assert.equal(index.index, Math.ceil(619999/3));
  assert.equal(index.pairs.length, pageSize * 2);
  assert.equal(index.checkpoints.length, Math.ceil(count/pageSize));
  const searchReads = reads;
  assert.equal(searchReads, Math.ceil(length / 65536));
  for (const i of [0, count-1, pageSize, pageSize - 1, 705432]) {
    reads = 0;
    const page = execute({...options, page:requestPage(i, index)}, source);
    const n = 2 * (i - page.base);
    assert.deepEqual([...page.pairs.slice(n,n+2)], [i * 3, i * 3 + 2]);
    assert.ok(reads <= 3);
  }
  reads = 0;
  let written = 0, chunks = 0;
  execute({...options, replacement:{regex:true, template:'$2$<n>'}}, source, chunk => {
    const offset = written % 3;
    const expected = '9x '.repeat(Math.ceil((chunk.length + offset) / 3));
    assert.equal(chunk, expected.slice(offset,offset + chunk.length));
    maxWrite = Math.max(maxWrite, chunk.length);
    written += chunk.length;
    chunks++;
  });
  assert.equal(written, length);
  assert.equal(chunks, Math.ceil(length / 65536));
  assert.equal(maxRead, 65536);
  assert.equal(maxWrite, 65536);
  if (process.env.MARKDOWNRE_FIND_STRESS === '1') {
    console.log({length, count, searchReads, replaceReads:reads, chunks, maxRead, maxWrite,
      pairs:index.pairs.length / 2, checkpoints:index.checkpoints.length});
  }
});

test('zero-width page seeks retain lookbehind and skip split surrogates on random reads', () => {
  const text = '前😀x'.repeat(3 * pageSize + 1);
  const options = {pattern:/(?<=前😀)(?=x)/gmu, length:text.length};
  const read = (start, length) => {
    if (/[\uDC00-\uDFFF]/.test(text[start])) return null;
    if (/[\uDC00-\uDFFF]/.test(text[start + length])) length--;
    return text.slice(start,start + length);
  };
  const index = execute({...options,anchor:text.length}, read, null, 127);
  assert.equal(index.index, 0);
  assert.equal(index.pairs[0], 3);
  for (const i of [index.count - 1, pageSize, pageSize - 1]) {
    const page = execute({...options,page:requestPage(i,index)}, read, null, 127);
    const n = 2 * (i - page.base), start = 4 * i + 3;
    assert.deepEqual([...page.pairs.slice(n,n + 2)], [start,start]);
  }
});

test('a malformed disk response and excessive ambiguous backtracking fail explicitly', () => {
  const length = 90000;
  assert.throws(() => execute({pattern:/z/gu, length}, () => null), /Invalid read/);
  assert.throws(() => execute({pattern:/(?:a|aa)+\n/gu, length}, (_,size) => 'a'.repeat(size)), /too complex/);
});
