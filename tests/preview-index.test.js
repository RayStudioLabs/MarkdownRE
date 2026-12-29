import test from 'node:test';
import assert from 'node:assert/strict';
import {applyPagePatch, atOrBefore, checkPagePatch, DefinitionError, indexMarkdown, maxDefinitionChars, maxPageChars, pageInput,
  planPagePatch, readDefinitions, streamIndex} from '../web/src/preview-index.js';
import {PreviewPages} from '../web/src/preview-pages.js';
import {renderMarkdown} from '../web/src/render.js';

function verify(text) {
  const index = indexMarkdown(text);
  let offset = 0;
  for (const p of index.pages) {
    assert.equal(p.from, offset);
    assert.ok(p.to > offset && p.to - offset <= maxPageChars);
    assert.ok(p.line > 0 && p.last >= p.line);
    assert.ok(text.slice(p.from, p.to).isWellFormed());
    offset = p.to;
  }
  assert.equal(offset, text.length);
  return index;
}

test('100k lines have contiguous bounded pages and a searchable heading index', () => {
  const text = '# First\n\n' + '中文 **notes** 😀\n\n'.repeat(49998) + '## Middle *heading*\n\n# Last\n';
  const {pages, headings} = verify(text);
  assert.deepEqual(headings.map(h => h.title), ['First', 'Middle heading', 'Last']);
  assert.ok(pages.length < 1500 && pages.length > 600);
  for (const line of [1, 72, 50000, 99999]) {
    const page = pages[atOrBefore(pages, line, p => p.line)];
    assert.ok(page.line <= line && page.last >= line);
  }
});

test('long backtick, tilde, math and unclosed fences never create phantom headings', () => {
  for (const marker of ['````', '~~~', '$$']) {
    for (const closed of [true, false]) {
      const body = ('# inside\n``\n\n<em>literal</em>\n').repeat(270);
      const text = 'Before\n\n' + marker + '\n' + body + (closed ? marker + '\n\n# After' : '');
      const {pages, headings, definitions} = verify(text);
      const preview = pages.map(p => pageInput(p, text.slice(p.from, p.to), definitions, text));
      assert.equal(preview.filter(p => p.literal).map(p => p.text).join(''), body);
      assert.deepEqual(headings.map(h => h.title), closed ? ['After'] : []);
    }
  }
});

test('ordinary multi-line syntax and links defined outside the preview window survive page boundaries', async () => {
  const text = 'Intro\n\n'.repeat(35) + '```js\n# not a heading\n\nlet x = 1;\n```\n\n' +
    '[site][Doc]\n\n' + 'More\n\n'.repeat(200) + '[doc]: https://example.org/\n\nHeading\n===\n';
  const {pages, headings, definitions} = verify(text);
  assert.deepEqual(headings.map(h => h.title), ['Heading']);
  const inputs = pages.map(p => pageInput(p, text.slice(p.from, p.to), definitions, text));
  assert.match((await renderMarkdown(inputs.find(p => p.text.includes('let x')).text)), /hljs/);
  assert.match((await renderMarkdown(inputs.find(p => p.text.includes('[site]')).text)), /href="https:\/\/example.org\/"/);
});

test('a reference-heavy stream retains only ranges and reads the requested definitions in order', async () => {
  const key = i => '标签💡' + 'x'.repeat(945) + i;
  const url = i => 'https://example.org/' + i + '/' + 'q'.repeat(3000);
  const links = [999, 0, 1, 2];
  const text = links.map(i => '[link][' + key(i) + ']').join(' ') + '\n\n' + 'filler\n\n'.repeat(120) +
    Array.from({length:1000}, (_, i) => '[' + key(i) + ']: ' + url(i) + '\n').join('');
  const stream = streamIndex({skipHeadings:true});
  let index;
  for (let i = 0; i < text.length; i += 16381) index = stream.append(text.slice(i, i+16381), i+16381 >= text.length);
  assert.equal(index.definitions.size, 1000);
  for (const [key, range] of index.definitions) {
    assert.equal(typeof key, 'number');
    assert.deepEqual(Object.keys(range), ['offset', 'length']);
    assert.equal(text[range.offset], '[');
    assert.equal(text[range.offset + range.length], '\n');
  }
  const page = index.pages[0], raw = text.slice(page.from, page.to);
  const {ranges} = pageInput(page, raw, index.definitions);
  assert.equal(ranges.length, 4);
  let calls = 0, units = 0, reading = false;
  const lines = await readDefinitions(ranges, async (offset, length) => {
    assert.equal(reading, false);
    reading = true;
    calls++;
    units += length;
    await Promise.resolve();
    reading = false;
    return text.slice(offset, offset + length);
  });
  assert.equal(calls, 2);
  assert.ok(units < 16 * 1024);
  const input = pageInput(page, raw, index.definitions, lines);
  const html = await renderMarkdown(input.text);
  for (const i of links) assert.ok(html.includes('href="' + url(i) + '"'));
  assert.equal(html.includes(url(3)), false);
  await assert.rejects(readDefinitions(ranges, () => 'short'), DefinitionError);
  assert.throws(() => pageInput(page, raw, index.definitions, []), DefinitionError);
});

test('the exact per-page reference budget is accepted and excess definitions fail explicitly', async () => {
  const length = maxDefinitionChars / 8 - 2;
  const definitions = Array.from({length:9}, (_, i) => ('[r' + i + ']: https://example.org/').padEnd(length, 'x')).join('\n');
  const refs = Array.from({length:8}, (_, i) => '[test][r' + i + ']').join(' ') + ' [test][r0]';
  const text = refs + '\n\n' + 'filler\n\n'.repeat(100) + definitions;
  const index = indexMarkdown(text), page = index.pages[0], raw = text.slice(page.from, page.to);
  const {ranges} = pageInput(page, raw, index.definitions);
  assert.equal(ranges.length, 8);
  let calls = 0, units = 0;
  const lines = await readDefinitions(ranges, (offset, count) => {
    assert.ok(count <= 32 * 1024);
    calls++;
    units += count;
    return text.slice(offset, offset + count);
  });
  assert.equal(calls, 4);
  assert.ok(units <= maxDefinitionChars);
  assert.equal(pageInput(page, raw, index.definitions, lines).text.length, raw.length + maxDefinitionChars);
  assert.throws(() => pageInput(page, raw + '[more][r8]', index.definitions), DefinitionError);
  assert.throws(() => pageInput(page, '[r0] '.repeat(300), index.definitions), /link expansion/);
});

test('a definition-like paragraph is neither hidden nor appended to another page', async () => {
  const prefix = '[target][see]\n\n' + 'paragraph\n\n'.repeat(100);
  for (const size of [5000, 25000]) {
    const url = 'https://example.test/' + 'a'.repeat(size);
    for (const body of ['[see]: ' + url + '(', '[see]: ' + url + ')', '[  ]: ' + url,
      'prior paragraph\n[see]: ' + url]) {
      const text = prefix + body;
      const {pages, definitions} = verify(text);
      assert.equal(definitions.size, 0);
      const inputs = pages.map(p => pageInput(p, text.slice(p.from, p.to), definitions, text));
      assert.equal(inputs.map(p => p.text).join(''), text);
      assert.doesNotMatch(await renderMarkdown(inputs[0].text), /href=/);
    }
    for (const before of ['', '# Title\n', '[other]: https://other.test/\n', '~~~\ncode\n~~~\n']) {
      const text = prefix + before + '[see]: ' + url + '(abc)';
      const {pages, definitions} = verify(text);
      assert.ok(definitions.has('see'));
      const input = pageInput(pages[0], text.slice(0, pages[0].to), definitions, text);
      assert.ok((await renderMarkdown(input.text)).includes(url + '(abc)'));
    }
  }
});

test('inline links, full link captions, escaped brackets and code do not spend the definition budget', async () => {
  const huge = '[see]: https://unused.test/' + 'x'.repeat(maxDefinitionChars);
  const text = '[see](https://inline.test/)\n\n`[see]` and \\[see]\n\n~~~\n[see]\n~~~\n\n' +
    '[see][real] ![see][image] [real][] [real]\n\n' + 'more\n\n'.repeat(120) +
    '[real]: https://used.test/\n[image]: ./picture.png\n' + huge;
  const {pages, definitions} = verify(text);
  const page = pages[0], raw = text.slice(0, page.to);
  const {ranges} = pageInput(page, raw, definitions);
  assert.equal(ranges.length, 2);
  const html = await renderMarkdown(pageInput(page, raw, definitions, text).text);
  assert.match(html, /href="https:\/\/inline.test\//);
  assert.equal(html.match(/href="https:\/\/used.test\//g).length, 3);
  assert.match(html, /<img src="\.\/picture.png"/);
  assert.doesNotMatch(html, /unused.test/);
  assert.throws(() => pageInput(page, raw + '\n[see]', definitions), DefinitionError);
});

test('a single definition can cross several source reads without becoming visible or losing Unicode', async () => {
  const start = '[target][ref]\n\n' + 'paragraph\n\n'.repeat(120);
  const line = '[REF]: https://example.org/' + 'a'.repeat(31000) + '💡' + 'b'.repeat(17000);
  const stream = streamIndex();
  stream.append(start + line.slice(0, line.indexOf('💡') + 1));
  const text = start + line + '\n';
  const index = stream.append(line.slice(line.indexOf('💡') + 1) + '\n', true);
  assert.deepEqual(index, indexMarkdown(text));
  assert.ok(index.pages.filter(p => p.from >= start.length).every(p => p.hidden));
  const page = index.pages[0], raw = text.slice(page.from, page.to);
  const {ranges} = pageInput(page, raw, index.definitions);
  const lines = await readDefinitions(ranges, (offset, length) => text.slice(offset, offset + length));
  assert.deepEqual(lines, [line]);
  assert.ok(pageInput(page, raw, index.definitions, lines).text.endsWith(line));

  const oversized = streamIndex();
  oversized.append(start + '[ref]: https://example.org/' + 'x'.repeat(maxDefinitionChars));
  const large = oversized.append('suffix\n', true);
  assert.throws(() => pageInput(large.pages[0], raw, large.definitions), DefinitionError);
});

test('long tables repeat the header for rendering only, and long lines split between code points', async () => {
  const header = '| Left | Right |\n| --- | --- |\n';
  const text = header + '| Data | **Cell** |\n'.repeat(500);
  const {pages, definitions} = verify(text);
  assert.ok(pages.length >= 3);
  for (const p of pages.slice(1)) {
    const input = pageInput(p, text.slice(p.from, p.to), definitions, text);
    assert.ok(input.text.startsWith(header));
    assert.equal(input.offset, -header.length);
    assert.match(await renderMarkdown(input.text), /<table/);
  }
  const long = 'a'.repeat(maxPageChars - 1) + '😀'.repeat(80000) + '\n# End\n';
  const indexed = verify(long);
  assert.equal(indexed.headings.at(-1).line, 2);
  assert.ok(indexed.pages.slice(0, -1).every(p => p.literal));
});

test('comments, scripts and raw HTML never activate Markdown across page boundaries', async () => {
  for (const [open, close, hidden] of [['<!--','-->',true], ['<script type="text/javascript">','</script>',true],
    ['<template>', '</template>', true], ['<style>','</style>',false], ['<textarea>','</textarea>',false], ['<pre>','</pre>',false]]) {
    const body = 'muted\n\n'.repeat(90) + '# Nonvisible\n\n![hidden](https://example.invalid/p.png)\n\n' +
      '[private]: https://example.invalid/\n' + 'muted\n\n'.repeat(90);
    const text = '# Before\n\n' + open + '\n' + body + close + ' tail\n\n# After';
    const {pages, headings, definitions} = verify(text);
    const inputs = pages.map(p => pageInput(p, text.slice(p.from, p.to), definitions, text));
    assert.deepEqual(headings.map(h => h.title), ['Before','After']);
    assert.equal(definitions.size, 0);
    if (hidden) assert.ok(!inputs.some(p => p.text.includes('Nonvisible')));
    assert.ok(inputs.some(p => p.text.includes('tail')));
    for (const input of inputs.filter(p => !p.literal)) {
      assert.doesNotMatch(await renderMarkdown(input.text), /<img|Nonvisible/);
    }
  }
  const text = '<!--\n' + 'A'.repeat(maxPageChars - 1) + '😀'.repeat(40000) + '\n# hidden';
  assert.ok(verify(text).pages.every(page => page.hidden));
});

test('list and quote fences spanning pages keep their Markdown examples inert', async () => {
  for (const [open, indent] of [['- ~~~','  '], ['> ~~~','> '], ['> - ~~~','>   '], ['1. ~~~','   ']]) {
    const text = open + '\n' + (indent+'code\n').repeat(172) + indent +
      '![hidden](https://example.invalid/photo.png)\n' + indent + '# fake\n' + indent + '~~~\n# Real\n';
    const {pages, headings, definitions} = verify(text);
    assert.deepEqual(headings.map(h => h.title), ['Real']);
    for (const page of pages) {
      const input = pageInput(page, text.slice(page.from, page.to), definitions, text);
      if (!input.literal) assert.doesNotMatch(await renderMarkdown(input.text), /<img/);
    }
  }
  const implicit = '> ~~~\n' + '> code\n'.repeat(160) + '# outside\n';
  assert.deepEqual(verify(implicit).headings.map(h => h.title), ['outside']);
});

test('deeply quoted non-HTML and long invalid table rows leave the index usable', () => {
  const expected = '# Still visible\n';
  const heavy = '> '.repeat(4000) + '<x>\n| Header |\n|---' + ' '.repeat(20000) + 'x\n';
  assert.deepEqual(verify(heavy + expected).headings, [{line:4, level:1, title:'Still visible'}]);
});

// Reproduce the view's compact edit log. The worker only receives the new
// contents of the selected pages, with no copy of the old document.
function tryPatch(index, text, edits) {
  const changes = edits.map(([start, size, value]) => {
    text = text.slice(0, start) + value + text.slice(start + size);
    return {start, end:start + size, delta:value.length - size};
  });
  const plan = planPagePatch(index.pages, changes, index.length, text.length);
  if (!plan) return {text};
  const raw = text.slice(plan.from, plan.to);
  assert.ok(raw.length <= maxPageChars * 3);
  return {text, plan, raw, patch:checkPagePatch(index.pages, plan, raw)};
}

test('local preview edits match a complete index, including headings and later references and fences', () => {
  const part = '普通行 **Markdown** 🍵 [doc]\n\n'.repeat(24998);
  let text = '# First\n\n' + part + '## Middle\n\n' + part +
    '~~~\n' + '# not a title\n'.repeat(350) + '~~~\n[doc]: https://example.org/\n# Last';
  const index = indexMarkdown(text);
  const middle = text.indexOf('Middle');
  const accept = edits => {
    const next = tryPatch(index, text, edits);
    assert.ok(next.patch);
    assert.ok(next.raw.length < text.length / 10);
    applyPagePatch(index, next.patch);
    text = next.text;
    assert.deepEqual(index, indexMarkdown(text));
  };
  accept([[middle, 6, '中'], [middle + 1, 0, '间'], [middle + 2, 0, '😀']]);
  assert.equal(index.headings[1].title, '中间😀');
  accept([[text.indexOf('普通行', middle), 3, '局部修改']]);
  accept([[0, 7, 'Opening paragraph']]);
  assert.deepEqual(index.headings.map(h => h.title), ['中间😀', 'Last']);
});

test('long-label collisions resolve against exact source after an offset-changing patch', async () => {
  const label = '示例'.repeat(30), first = label + 'a~', second = label + 'b_';
  const text = '[target][' + second + ']\n\n' + 'plain text\n\n'.repeat(500) +
    '[' + first + ']: https://example.org/wrong\n[' + second + ']: https://example.org/right\n';
  const index = indexMarkdown(text);
  assert.equal(index.definitions.size, 1);
  const edited = tryPatch(index, text, [[index.pages[2].from, 0, '新😀']]);
  assert.ok(edited.patch);
  applyPagePatch(index, edited.patch);
  assert.deepEqual(index, indexMarkdown(edited.text));
  const page = index.pages[0], raw = edited.text.slice(page.from, page.to);
  const {ranges} = pageInput(page, raw, index.definitions);
  assert.equal(ranges.length, 2);
  const lines = await readDefinitions(ranges, (offset, length) => edited.text.slice(offset, offset + length));
  const input = pageInput(page, raw, index.definitions, lines);
  assert.doesNotMatch(input.text, /wrong/);
  assert.match(await renderMarkdown(input.text), /href="https:\/\/example.org\/right"/);
});

test('edits spanning pages, changing boundaries or touching contextual syntax request a stream rebuild', () => {
  const text = 'line\n'.repeat(1200);
  const index = indexMarkdown(text), page = index.pages[2];
  const start = page.from + 25;
  assert.ok(tryPatch(index, text, [[start, 0, '# ']]).patch);
  assert.ok(tryPatch(index, text, [[text.length - 1, 0, ' end']]).patch);
  for (const value of ['~~~', '$$', '<!--', '[doc]: https://example.org', '---', 'extra\nline']) {
    assert.equal(tryPatch(index, text, [[start, 4, value]]).patch, undefined, value);
  }
  assert.equal(tryPatch(index, text, [[page.from + 5 * 100, 0, '# ']]).patch, undefined);
  assert.equal(tryPatch(index, text, [[start, 0, '!'], [page.to + 10, 0, '!']]).plan, undefined);
  assert.equal(tryPatch(index, text, [[page.to - 2, 3, '']]).plan, undefined);
  for (const section of ['~~~\nbody\n~~~', '<!--\nbody\n-->', '| body |\n| --- |', '[doc]: body', 'body\n===']) {
    const old = text + section + '\n' + text;
    assert.equal(tryPatch(indexMarkdown(old), old, [[old.indexOf('body'), 4, 'change']]).patch, undefined);
  }
});

test('a patch invalidates only the edited page and shifts later visible search offsets', () => {
  const text = 'line\n'.repeat(1200);
  const {pages, headings} = indexMarkdown(text);
  const {patch} = tryPatch({pages, length:text.length}, text, [[pages[2].from + 5, 0, '# ']]);
  assert.ok(patch);
  const nodes = new Map([1, 2, 3].map(i => [i, {
    ready:true, offset:pages[i].from, spans:[], domIndex:{}
  }]));
  let updated = false;
  PreviewPages.prototype.patch.call({pages, headings, nodes, update() { updated = true; }}, patch);
  assert.ok(updated);
  assert.equal(nodes.get(2).ready, false);
  assert.equal(nodes.get(2).domIndex, null);
  for (const i of [1, 3]) {
    assert.ok(nodes.get(i).ready);
    assert.equal(nodes.get(i).offset, pages[i].from);
    assert.ok(nodes.get(i).domIndex);
  }
  assert.deepEqual(headings, [{line:pages[2].line + 1, title:'line', level:1}]);
});

test('a worker patch needs the exact preceding index, even after skipped preview requests', async () => {
  const text = '[site][doc]\n\n' + 'body\n'.repeat(2000) + '# Tail\n\n[doc]: https://example.org/';
  const index = indexMarkdown(text);
  const {plan, raw, patch, text:edited} = tryPatch(index, text, [[4013, 4, '更新了']]);
  assert.ok(patch);
  const original = globalThis.self;
  let answer;
  globalThis.self = {postMessage(value) { answer = structuredClone(value); }};
  try {
    await import('../web/src/preview-worker.js');
    const request = async data => {
      answer = null;
      await self.onmessage({data});
      return answer;
    };
    assert.equal((await request({type:'chunk', id:4, text, first:true, last:true})).type, 'index');
    assert.equal((await request({type:'patch', id:7, base:3, plan, raw})).type, 'resync');
    assert.deepEqual(await request({type:'patch', id:8, base:4, plan, raw}), {type:'patch', id:8, patch});
    assert.equal((await request({type:'patch', id:9, base:4, plan, raw})).type, 'resync');
    assert.equal((await request({type:'patch', id:10, base:8, plan, raw:raw.slice(1)})).type, 'resync');
    const message = {type:'page', id:8, number:0, raw:edited.slice(0, index.pages[0].to)};
    const {type, ranges} = await request(message);
    assert.equal(type, 'definitions');
    assert.equal(ranges[0].offset, edited.indexOf('[doc]:'));
    const references = await readDefinitions(ranges, (offset, length) => edited.slice(offset, offset + length));
    assert.match((await request({...message, references})).html, /href="https:\/\/example.org\//);
    await request({type:'document', id:12, text, large:true});
    assert.match((await request({type:'page', id:12, number:0})).html, /href="https:\/\/example.org\//);
  } finally {
    if (original === undefined) delete globalThis.self;
    else globalThis.self = original;
  }
});
