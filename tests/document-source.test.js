import test from 'node:test';
import assert from 'node:assert/strict';
import {documentSource, readSize} from '../web/src/document-source.js';
import {streamIndex, indexMarkdown, maxPageChars} from '../web/src/preview-index.js';

test('disk ranges respect UTF-16 boundaries and discard replies after reload', async () => {
  const text = 'a'.repeat(readSize - 1) + '😀\n末尾';
  const calls = [];
  const source = documentSource({id:'a', length:text.length}, (type, data) => calls.push({type, ...data}), () => 'unavailable');
  const full = source.snapshot();
  assert.equal(calls[0].length, readSize);
  const reply = (i, start, end) => source.receive({type:'sourceRange', sourceId:'a', request:calls[i].request, text:text.slice(start, end)});
  source.receive({sourceId:'b', request:calls[0].request, text:'invalid'});
  reply(0, 0, readSize - 1);
  await Promise.resolve();
  assert.equal(calls[1].start, readSize - 1);
  reply(1, readSize - 1);
  assert.ok(await full === text);
  await assert.rejects(source.read(0, readSize + 1));
  assert.equal(source.book.lines, 2);
  assert.equal(source.book.offsetAt(1), text.indexOf('\n') + 1);
  assert.equal(await source.index(), source.book);
  assert.equal(calls.length, 2, 'the preview scan already built the line index');
  const late = source.read(0, 100);
  source.close();
  await assert.rejects(late, /unavailable/);
  reply(2, 0, 100);
  await assert.rejects(source.read(0, 1));
});

test('chunked indexing agrees with a continuous scan even through table and fence boundaries', () => {
  const value = ('# Header\n\n[site][example]\n\n' + '```md\n# not a header\n```\n\n' +
    '| A | B |\n| --- | --- |\n' + '| x | y |\n'.repeat(210)).repeat(20) + '\n[example]: https://example.org/';
  const expected = indexMarkdown(value);
  for (const size of [1, 17, 117, 4096, 16384]) {
    const reader = streamIndex();
    let result;
    for (let i = 0; i < value.length; i += size) result = reader.append(value.slice(i, i + size), i + size >= value.length);
    assert.deepEqual(result, expected);
  }
});

test('one very long line needs only bounded source ranges and preserves following line numbers', () => {
  const stream = streamIndex();
  const data = '😀'.repeat(readSize / 2);
  for (let i = 0; i < 15; i++) stream.append(data);
  const index = stream.append('x\n## After\n', true);
  assert.deepEqual(index.headings, [{line:2, level:2, title:'After'}]);
  assert.equal(index.length, 15 * data.length + 11);
  let next = 0;
  for (const page of index.pages) {
    assert.equal(page.from, next);
    assert.ok(page.to - page.from <= maxPageChars);
    if (page.line === 1) { assert.equal(page.last, 1); assert.ok(page.literal); }
    next = page.to;
  }
  assert.equal(next, index.length);
});
