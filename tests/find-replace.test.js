import test from 'node:test';
import assert from 'node:assert/strict';
import {bufferedReplacement, replacementParts} from '../web/src/find-replace.js';
import {createFindOperation} from '../web/src/find-operation.js';
import {FindIndex, requestPage} from '../web/src/find-index.js';

// The fixture alone collects output chunks and pages for exact comparisons.
function stream(text, size, options) {
  const chunks = [];
  function execute(page) {
    const scan = createFindOperation({...options, length:text.length, page}, size);
    let step = scan.next();
    while (!step.done) {
      const {type, start, length} = step.value;
      if (type === 'read') {
        assert.ok(start >= 0 && length > 0 && length <= 262144 && start + length <= text.length);
        let end = start + length;
        if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
        step = scan.next(/[\uDC00-\uDFFF]/.test(text[start]) ? null : text.slice(start, end));
      } else {
        assert.equal(type, 'write');
        assert.ok(step.value.text.length <= 65536);
        assert.doesNotMatch(step.value.text, /[\r]|^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
        chunks.push(step.value.text);
        step = scan.next();
      }
    }
    return step.value;
  }
  const result = execute();
  if (options.replacement) return {text:chunks.join(''), chunks};
  const matches = [...result.pairs];
  while (matches.length < result.count * 2) matches.push(...execute(requestPage(matches.length/2, result)).pairs);
  return {matches};
}
function replaceMatches(text, pattern, replacement) {
  return stream(text, 6, {pattern, replacement}).text;
}

test('single and bulk replacements share named, numbered, escaped and literal tokens', () => {
  const pattern = /(?<letter>x)(9)(Y)?/gimu;
  const match = pattern.exec('x9');
  const template = "$$|$&|$1|$01|$2|$3|$4|$12|$0|$<letter>|$<unknown>|$`|$'";
  const expected = "$|x9|x|x|9||$4|x2|$0|x||$`|$'";
  assert.equal([...replacementParts(template, true)(match)].join(''), expected);
  assert.equal([...replacementParts(template, false)(match)].join(''), template);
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
  const index = new FindIndex(0);
  const start = 2 ** 32;
  index.record(0,1);
  index.record(start,start+1);
  index.record(start+1,start+2);
  assert.deepEqual([...index.result().pairs], [0,1, start,start+1, start+1,start+2]);
});

test('replacement streams scalar-safe LF chunks even at template and capture boundaries', () => {
  const pattern = /(?<range>START[\s\S]+?END)/gmu;
  const text = '😀START' + '🚀正文\n'.repeat(50000) + 'END!!';
  const template = 'q'.repeat(65535) + '😀\r\n$<range>-$&\r$1';
  const {text:output, chunks} = stream(text, 65536, {pattern,replacement:{template,regex:true}});
  assert.equal(output, text.replace(pattern, template).replace(/\r\n?/g,'\n'));
  assert.ok(chunks.length > 10);
});

test('rendered searches respect individual block boundaries without joining Markdown blocks', () => {
  const values = ['xy','abcxyz😀'.repeat(1100),'😀','x','y','xy'];
  const text = values.join('');
  let offset = 0;
  const blocks = values.map(value => {
    const block = [offset, value.length];
    offset += value.length;
    return block;
  });
  for (const pattern of [/^xy$/gimu, /x(?=y)/gmu, /(?<=x)y/gmu, /^|$/gmu, /(?:)/gmu, /😀/gmu]) {
    const expected = values.flatMap((value,i) => Array.from(value.matchAll(pattern), match => {
      const start = blocks[i][0] + match.index;
      return [start,start + match[0].length];
    }).flat());
    assert.deepEqual(stream(text,25,{pattern,blocks,width:0}).matches, expected);
  }
  assert.deepEqual(stream('hilosthit',4,{blocks:[[0,2],[6,3]],pattern:/hit|lost/gmu}).matches,[6,9]);
});

test('small regex replacements keep native history and larger output promotes only once, with bounded writes', async () => {
  let changes = [], promoted = 0;
  const create = () => bufferedReplacement(10,1,text=>changes.push(text), () => {
    promoted++;
    const parts = [];
    return {
      async append(text) { assert.ok(text.length <= 65536); parts.push(text); },
      commit() { changes.push(parts); return parts.reduce((n,t)=>n+t.length,0); },
      abort() { parts.length = 0; }
    };
  });
  const small = create();
  await small.append('first');
  await small.append('😀');
  assert.equal(small.commit(),7);
  assert.equal(promoted,0);
  assert.deepEqual(changes,['first😀']);
  const large = create();
  for (let i=0;i<5;i++) await large.append(String(i).repeat(65536));
  assert.equal(promoted,1);
  assert.equal(changes.length,1);
  assert.equal(large.commit(),5*65536);
  assert.deepEqual(changes[1].map(text=>text[0]),['0','1','2','3','4']);
  const interrupted = create();
  await interrupted.append('\n'.repeat(3000));
  interrupted.abort();
  assert.equal(promoted,2);
  assert.throws(()=>interrupted.commit(),/Cancelled/);
  assert.equal(changes.length,2);
});
