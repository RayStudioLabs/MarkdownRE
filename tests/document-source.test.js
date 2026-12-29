import test from 'node:test';
import assert from 'node:assert/strict';
import {pasteChunks} from '../web/src/paged-input.js';
import {documentSource, readSize, writeSize} from '../web/src/document-source.js';
import {streamIndex, indexMarkdown, maxPageChars} from '../web/src/preview-index.js';

test('disk ranges respect UTF-16 boundaries and discard replies after reload', async () => {
  const text = 'a'.repeat(readSize - 1) + '😀\n末尾';
  const calls = [];
  const source = documentSource({id:'a', length:text.length}, (type, data) => calls.push({type, ...data}), () => 'unavailable');
  const indexing = source.index();
  assert.equal(calls[0].length, readSize);
  const reply = (i, start, end) => source.receive({type:'sourceRange', sourceId:'a', request:calls[i].request, text:text.slice(start, end)});
  source.receive({sourceId:'b', request:calls[0].request, text:'invalid'});
  reply(0, 0, readSize - 1);
  await Promise.resolve();
  assert.equal(calls[1].start, readSize - 1);
  reply(1, readSize - 1);
  assert.equal((await indexing).scanned, text.length);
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

test('paste chunks normalize CRLF and preserve complete Unicode scalars at every seam', () => {
  const raw = 'a'.repeat(writeSize-1) + '\r\n' + 'b'.repeat(writeSize-3) + '😀\r' + '字📝\n'.repeat(90000);
  const blocks = [...pasteChunks(raw)];
  assert.ok(blocks.length > 6);
  assert.ok(blocks.every(({text}) => text.length <= writeSize && !text.includes('\r') && text.isWellFormed()));
  assert.equal(blocks.at(-1).end, raw.length);
  assert.ok(blocks.map(b=>b.text).join('') === raw.replace(/\r\n?/g,'\n'));
});

test('a staged paste waits for each acknowledgement, then publishes just one undoable manifest', async () => {
  const sent = [];
  let current;
  const source = documentSource({id:'paste',length:0,promote:true}, (type, data) => {
    sent.push({type, ...data});
    if (type === 'stageSource') {
      assert.equal(current, undefined, 'unacknowledged writes accumulated');
      current = data;
    }
  }, () => 'failed');
  const raw = '```js\r\n' + 'let 日 = "😀";\r\n'.repeat(100000) + '```\n';
  const stream = source.begin([{rangeOffset:0,rangeLength:0}]);
  let units = 0;
  for (const {text} of pasteChunks(raw)) {
    const write = stream.append(text);
    assert.equal(current.offset, units);
    assert.equal(source.length, 0);
    assert.equal(source.book.lines, 1);
    assert.throws(() => stream.commit());
    units += text.length;
    source.receive({type:'sourceStaged',sourceId:source.id,request:current.request});
    current = undefined;
    await write;
  }
  assert.equal(sent[0].promote,true);
  assert.equal(sent[0].append,'');
  assert.deepEqual(stream.commit(),{length:units,cursor:units});
  assert.equal(source.book.lines,100003);
  assert.equal(source.book.offsetAt(100002),units);
  assert.ok(source.book.fences.before(78000));
  assert.deepEqual(sent.at(-1),{type:'editSource',sourceId:source.id,tail:0,version:2,append:'',
    staged:sent[1].token,stagedLength:units,pieces:[0,units],length:units});
  stream.abort();
  assert.equal(sent.at(-1).type,'editSource');
  assert.equal(source.history('undo'),0);
  assert.equal(source.book.lines,1);
  assert.equal(source.history('redo'),units);
  assert.equal(source.book.lines,100003);
  assert.equal(source.book.undo.length,1);
  assert.equal(source.book.tail,units);
  source.close();
});

test('discarded staging rewinds line metadata and a late acknowledgement cannot affect new typing', async () => {
  const bridge = [];
  const source = documentSource({id:'retry', length:2}, (type,data) => bridge.push({type,...data}), ()=>'cancelled');
  source.book.scan('a\n',0);
  const reply = error => source.receive({type:'sourceStaged',sourceId:'retry',request:bridge.at(-1).request,error});
  const range = [{rangeOffset:1,rangeLength:0}];
  const cancelled = source.begin(range);
  const initial = cancelled.append('z'.repeat(6000)+'\n\n');
  reply();
  await initial;
  const second = cancelled.append('discard\n');
  reply('disk full');
  await assert.rejects(second,/disk full/);
  cancelled.abort();
  assert.equal(source.book.breaks.size,1);
  assert.deepEqual(source.book.breaks.longLines,[]);
  assert.equal(source.book.undo.length,0);
  assert.equal(source.version,0);
  assert.equal(bridge.at(-1).type,'abortSource');
  const obsolete = source.begin(range);
  const late = obsolete.append('b\n');
  const request = bridge.at(-1).request;
  source.change([{...range[0],text:'C\n'}]);
  source.receive({type:'sourceStaged',sourceId:'retry',request});
  await assert.rejects(late);
  assert.throws(() => obsolete.commit());
  assert.equal(source.book.lines,3);
  assert.equal(source.book.offsetAt(1),3);
  assert.equal(source.book.tail,4);
  source.close();
});

test('large multi-cursor input reuses physical characters and spreads rows in selection order', () => {
  for (const spread of [false,true]) {
    const source = documentSource({id:'spread',length:3},()=>{},()=>'failed');
    source.book.scan('A\nB',0);
    const book = source.book;
    const stage = book.stage([{rangeOffset:2,rangeLength:0,index:0},{rangeOffset:0,rangeLength:0,index:1}]);
    const line = '😀'.repeat(60000);
    stage.append(line);
    stage.append(spread ? '\nZ\n' : '\nZ\nQ\n');
    const {cursor} = stage.commit();
    const physical = 'A\nB' + line + (spread ? '\nZ\n' : '\nZ\nQ\n');
    const input = physical.slice(3);
    const actual = book.runs.map(r=>physical.slice(r.from,r.from+r.end-r.start)).join('');
    const expected = spread ? 'ZA\n' + line + 'B' : input + 'A\n' + input + 'B';
    assert.ok(actual === expected);
    assert.equal(cursor,spread ? 1 : input.length);
    assert.equal(book.lines,expected.split('\n').length);
    assert.equal(book.tail,physical.length);
    assert.equal(book.history('undo').change.length,3);
    source.close();
  }
});
