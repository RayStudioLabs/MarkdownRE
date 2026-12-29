import test from 'node:test';
import assert from 'node:assert/strict';
import {isLargeDocument, isLargeText} from '../web/src/document-size.js';
import {createFormatter} from '../web/src/formatting-context.js';

function range(startLineNumber, startColumn, endLineNumber = startLineNumber, endColumn = startColumn) {
  return {startLineNumber, startColumn, endLineNumber, endColumn};
}

// Instrument the model boundary so a full read fails even on a fast machine.
function fixture(text) {
  let lines, starts, onChange;
  let reads = [];
  function index() {
    lines = text.split('\n');
    let pos = 0;
    starts = lines.map(line => { const offset = pos; pos += line.length + 1; return offset; });
  }
  index();
  const offset = (number, column) => starts[number - 1] + column - 1;
  const at = r => offset(r.startLineNumber, r.startColumn);
  const to = r => offset(r.endLineNumber, r.endColumn);
  const read = value => {
    reads.push(value.length);
    assert.ok(value.length <= 8192, 'oversized toolbar read');
    return value;
  };
  const model = {
    getValue:() => assert.fail('toolbar fetched the entire document'),
    getLineCount:() => lines.length,
    getLineLength:i => lines[i - 1].length,
    getLineContent:i => read(lines[i - 1]),
    getValueLength:() => text.length,
    getOffsetAt:({lineNumber, column}) => offset(lineNumber, column),
    getValueInRange:r => read(text.slice(at(r), to(r))),
    onDidChangeContent:fn => { onChange = fn; },
  };
  return {
    ...createFormatter(model, text),
    get text() { return text; },
    get reads() { return reads; },
    reset() { reads = []; },
    change(...pairs) {
      const changes = pairs.map(([range, text]) => ({range, text, rangeOffset:at(range), rangeLength:to(range) - at(range)}));
      for (const change of changes) {
        text = text.slice(0, change.rangeOffset) + change.text + text.slice(change.rangeOffset + change.rangeLength);
      }
      index();
      onChange({changes});
    },
  };
}

test('the size thresholds use UTF-16 lengths and include the final empty line', () => {
  const limit = 192 * 1024;
  assert.equal(isLargeDocument(limit - 1, 2999), false);
  assert.equal(isLargeDocument(limit, 1), true);
  assert.equal(isLargeDocument(3000, 3000), true);
  assert.equal(isLargeText('😀'.repeat(limit / 2)), true);
  assert.equal(isLargeText('中\n'.repeat(2998)), false);
  assert.equal(isLargeText('中\n'.repeat(2999)), true);
});

test('a 100k-line paste, toolbar and edits read a bounded excerpt and preserve UTF-16 offsets', () => {
  const f = fixture('first\n\nlast');
  const prefix = '🌱 第 1 行\n'.repeat(50_000);
  const large = prefix + '## 你好 **世界**\n' + 'more\n'.repeat(49_999);
  f.change([range(2, 1), large]);
  assert.equal(f.reads.length, 2);
  f.reset();
  const cursor = range(50_002, 10);
  assert.deepEqual(f.active(cursor), new Set(['h2', 'bold']));
  assert.deepEqual(f.active(range(50_002, 7)), new Set(['h2']));
  const edit = f.edit(cursor, 'bold');
  const base = 'first\n'.length + prefix.length;
  assert.deepEqual(edit, {from:base + 6, to:base + 12, text:'世界', start:base + 7, end:base + 7});
  assert.ok(f.available(cursor));
  assert.equal(f.reads.length, 2);
  assert.ok(Math.max(...f.reads) < 200);
  f.change([range(50_002, 7, 50_002, 13), edit.text]);
  assert.deepEqual(f.active(range(50_002, 8)), new Set(['h2']));
  assert.equal(f.reads.length, 5);
  f.change([range(2, 1, 100_002, 1), '']);
  assert.equal(f.text, 'first\n\nlast');
  assert.deepEqual(f.edit(range(2, 1), 'h1'), {from:6, to:6, text:'# ', start:8, end:8});
});

test('large full replacements, giant lines and select-all never parse a huge range', () => {
  const f = fixture('');
  f.change([range(1, 1), 'text\n'.repeat(99_999) + 'tail']);
  assert.deepEqual(f.reads, []);
  assert.equal(f.available(range(1, 1, 100_000, 5)), false);
  assert.equal(f.active(range(1, 1, 100_000, 5)).size, 0);
  assert.equal(f.edit(range(1, 1, 100_000, 5), 'ordered'), null);
  assert.deepEqual(f.reads, []);
  f.change([range(1, 1, 100_000, 5), 'x'.repeat(1_000_000) + '\n**short**']);
  assert.equal(f.active(range(1, 200_000)).size, 0);
  assert.equal(f.edit(range(1, 3), 'h1'), null);
  assert.deepEqual(f.reads, []);
  f.change([range(1, 8), '!']);
  assert.deepEqual(f.reads, [256]);
  assert.ok(f.active(range(2, 4)).has('bold'));
});

test('long literal blocks, longer closing markers and quoted fences keep their state on edits', () => {
  const f = fixture('~~~~js\n' + '# literal\n'.repeat(500) + '~~~\n# still literal\n~~~~~\n# live');
  assert.deepEqual(f.active(range(250, 3)), new Set(['codeblock']));
  assert.equal(f.edit(range(250, 3), 'h2'), null);
  assert.deepEqual(f.active(range(503, 3)), new Set(['codeblock']));
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.active(range(505, 3)), new Set(['h1']));
  f.change([range(250, 4), 'x']);
  assert.deepEqual(f.active(range(251, 3)), new Set(['codeblock']));
  f.change([range(250, 1), '~~~~\n']);
  assert.deepEqual(f.active(range(251, 3)), new Set(['h1']));
  f.change([range(250, 1, 251, 1), '']);
  assert.deepEqual(f.active(range(251, 3)), new Set(['codeblock']));
  const quoted = fixture('> ```js\n' + '> # literal\n'.repeat(150) + '# live\n' + 'a\n'.repeat(200));
  assert.deepEqual(quoted.active(range(121, 6)), new Set(['codeblock']));
  assert.deepEqual(quoted.active(range(152, 4)), new Set(['h1']));
});

test('complete fenced blocks, neighboring text and multiple simultaneous edits preserve command ranges', () => {
  const before = '中文\n'.repeat(199);
  const inner = '```js\n' + 'hello\n'.repeat(12) + '```';
  const f = fixture(before + inner + '\n# title\n' + 'after\n'.repeat(200));
  const cursor = range(207, 3);
  assert.deepEqual(f.active(cursor), new Set(['codeblock']));
  const edit = f.edit(cursor, 'mathblock');
  assert.equal(edit.from, before.length);
  assert.equal(edit.to, before.length + inner.length);
  assert.equal(edit.text, '$$\n' + 'hello\n'.repeat(12) + '$$');
  assert.equal(edit.start, before.length + 3 + 6 * 6 + 2);
  assert.deepEqual(f.active(range(214, 4)), new Set(['h1']));
  f.change([range(213, 1, 213, 4), '$$'], [range(200, 1, 200, 6), '$$']);
  assert.deepEqual(f.active(cursor), new Set(['mathblock']));
  assert.deepEqual(f.active(range(214, 4)), new Set(['h1']));
});

test('ordinary multiline formatting keeps neighboring lines and updates offsets after insertion', () => {
  const prefix = '中文🌱\n'.repeat(300);
  const f = fixture(prefix + '**hello\nworld**\n\na\n');
  const edit = f.edit(range(302, 3), 'bold');
  assert.equal(edit.from, prefix.length);
  assert.equal(edit.text, 'hello\nworld');
  assert.equal(edit.start, prefix.length + 8);
  f.change([range(1, 1), '中文\n']);
  const moved = f.edit(range(303, 3), 'bold');
  assert.equal(moved.from, prefix.length + 3);
  assert.equal(moved.start, prefix.length + 11);
});

test('tables are toggled as a whole, or left intact when too large', () => {
  const prefix = 'x\n'.repeat(160) + '\n';
  const header = '| a | b |\n| --- | --- |\n';
  const table = header + '| 1 | 2 |\n'.repeat(22);
  const f = fixture(prefix + table + '\nfooter');
  const cursor = range(177, 4);
  assert.deepEqual(f.active(cursor), new Set(['table']));
  const edit = f.edit(cursor, 'table');
  assert.equal(edit.from, prefix.length);
  assert.equal(edit.to, prefix.length + table.length - 1);
  const wide = fixture(prefix + header + '| 1 | 2 |\n'.repeat(999) + '\nfooter');
  assert.equal(wide.available(cursor), false);
  assert.equal(wide.edit(cursor, 'table'), null);
});

test('unclosed fences never discard content and changing a language leaves the rest of a long block alone', () => {
  const f = fixture('```js\ntext\nlast line');
  assert.equal(f.edit(range(2, 1), 'codeblock'), null);
  const long = fixture('```js\n' + 'text\n'.repeat(9000) + '```');
  long.change([range(1, 6), 'on']);
  assert.equal(long.reads.length, 1);
  assert.equal(long.available(range(7685, 1)), false);
  assert.deepEqual(long.active(range(7685, 1)), new Set(['codeblock']));
});

test('pathological nesting skips toolbar parsing without disabling the rest of the document', () => {
  for (const prefix of ['>'.repeat(6000), '- '.repeat(1200), ' > - '.repeat(100)]) {
    const f = fixture(prefix + ' text\n' + 'more\n'.repeat(500) + '# Real');
    assert.equal(f.available(range(1, 2)), false);
    assert.equal(f.active(range(1, 2)).size, 0);
    assert.equal(f.edit(range(1, 2), 'bold'), null);
    assert.ok(f.active(range(502, 4)).has('h1'));
  }
});
