import test from 'node:test';
import assert from 'node:assert/strict';
import {compileReplacement, createFindOperation} from '../web/src/find-replace.js';

function stream(text, size, options) {
  const scan = createFindOperation(options);
  for (let start = 0; ; ) {
    let end = Math.min(start + size, text.length);
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    const last = end === text.length;
    const result = scan({start, text:text.slice(start, end), last});
    if (last) return result;
    assert.ok(result.more);
    start = end;
  }
}
function replaceMatches(text, pattern, replacement) {
  return stream(text, 6, {pattern, replacement}).text;
}

test('single and bulk replacements share named, numbered, escaped and literal tokens', () => {
  const pattern = /(?<letter>x)(9)(Y)?/gimu;
  const match = pattern.exec('x9');
  const template = "$$|$&|$1|$01|$2|$3|$4|$12|$0|$<letter>|$<unknown>|$`|$'";
  const expected = "$|x9|x|x|9||$4|x2|$0|x||$`|$'";
  assert.equal(compileReplacement(template, true)(match), expected);
  assert.equal(compileReplacement(template, false)(match), template);
  assert.equal(replaceMatches('x9 x9', /(?<letter>x)(9)(Y)?/gimu, {template, regex:true}), expected + ' ' + expected);
  assert.equal(replaceMatches('x9', /(x)9/gu, {template:'$<letter>', regex:true}), '$<letter>');
  assert.equal(replaceMatches('x9', /x9/gu, {template, regex:false}), template);
});

test('unicode, zero-width matches, lookbehind and multiline anchors retain their original context', () => {
  const regex = true;
  assert.equal(replaceMatches('😀a', /(?=.)/gu, {template:'-', regex}), '-😀-a');
  assert.equal(replaceMatches('ab\nab', /(?<=a)b$/gmu, {template:'$&!', regex}), 'ab!\nab!');
  assert.equal(replaceMatches('a\nb\nc', /^(.)\n(.)$/gmu, {template:'$2\n$1', regex}), 'b\na\nc');
  assert.equal(replaceMatches('x'.repeat(10000), /x/gu, {template:'', regex}), '');
  assert.equal(replaceMatches('start ' + 'x9 '.repeat(10000) + 'end', /(x)(9)/gu, {template:'$2$1', regex}),
    'start ' + '9x '.repeat(10000) + 'end');
});

test('literal search and replacement match a single full pass across variable-sized reads', () => {
  for (const [text, query] of [
    ['a'.repeat(503), 'aaa'], ['abcabcabcabcab', 'abcab'], ['AaaaAAa', 'aA'],
    ['中😀文中😀文中😀文', '😀文中'], ['中文abc\n📝', 'abc\n📝'],
    ['😀a😀😀a😀😀', '😀a😀'], ['a😀z😀m😀', 'a😀z😀m😀😀'],
    ['x'.repeat(4095) + 'X\n', 'x'], ['a'.repeat(262143) + '跨块查找', '跨块查找']
  ]) {
    const pattern = new RegExp(query,'gimu'), template = '$1🍵', width = query.length;
    const offsets = Array.from(text.matchAll(pattern), m => [m.index, m.index + m[0].length]).flat();
    for (const size of text.length > 5000 ? [65536,262144] : [2,3,4,7,15,256]) {
      assert.deepEqual([...stream(text, size, {pattern,width}).matches], offsets);
      assert.equal(stream(text, size, {pattern,width,replacement:{template,regex:false}}).text,
        text.replace(pattern, () => template));
    }
  }
});

test('single regex replacement keeps lookaround and captures outside the current window', () => {
  const pattern = /(?<=前文\n)(?<letter>x)(9)(?=\n尾)/gimu;
  const text = '前文\nX9\n尾\n前文\nx9\n尾';
  const hit = {start:text.lastIndexOf('x9'), end:text.lastIndexOf('x9') + 2};
  const replacement = {template:'$2$<letter>:$&', regex:true, hit};
  assert.equal(stream(text, 2, {pattern, replacement}).text, '9x:x9');
  assert.throws(() => stream(text.slice(0, -1), 2, {pattern, replacement}), /Stale match/);
});

test('empty logical document and zero-width regex can still be searched and replaced', () => {
  const pattern = /^$/gmu;
  assert.deepEqual([...stream('', 2, {pattern}).matches], [0,0]);
  const replacement = {template:'new', regex:true, hit:{start:0,end:0}};
  assert.equal(stream('', 2, {pattern, replacement}).text, 'new');
  assert.equal(stream('xx😀xx', 2, {pattern:/xx/gu, width:2, replacement:{template:'',regex:false}}).text, '😀');
});

test('distant disk matches never wrap to a 32-bit offset', () => {
  const scan = createFindOperation({pattern:/x/gu, width:1});
  const start = 2 ** 32;
  assert.ok(scan({text:'x', start:0, last:false}).more);
  assert.deepEqual([...scan({text:'xx', start, last:true}).matches], [0,1, start,start+1, start+1,start+2]);
});
