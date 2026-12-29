import test from 'node:test';
import assert from 'node:assert/strict';
import {atOrBefore, indexMarkdown, maxPageChars, pageInput} from '../web/src/preview-index.js';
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
      const preview = pages.map(p => pageInput(p, text.slice(p.from, p.to), definitions));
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
  const inputs = pages.map(p => pageInput(p, text.slice(p.from, p.to), definitions));
  assert.match((await renderMarkdown(inputs.find(p => p.text.includes('let x')).text)), /hljs/);
  assert.match((await renderMarkdown(inputs.find(p => p.text.includes('[site]')).text)), /href="https:\/\/example.org\/"/);
});

test('long tables repeat the header for rendering only, and long lines split between code points', async () => {
  const header = '| Left | Right |\n| --- | --- |\n';
  const text = header + '| Data | **Cell** |\n'.repeat(500);
  const {pages, definitions} = verify(text);
  assert.ok(pages.length >= 3);
  for (const p of pages.slice(1)) {
    const input = pageInput(p, text.slice(p.from, p.to), definitions);
    assert.ok(input.text.startsWith(header));
    assert.equal(input.offset, -header.length);
    assert.match(await renderMarkdown(input.text), /<table/);
  }
  const long = 'a'.repeat(maxPageChars - 1) + '😀'.repeat(80000) + '\n# End\n';
  const indexed = verify(long);
  assert.equal(indexed.headings.at(-1).line, 2);
  assert.ok(indexed.pages.slice(0, -1).every(p => p.literal));
});
