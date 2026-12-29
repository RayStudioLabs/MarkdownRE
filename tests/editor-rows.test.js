import test from 'node:test';
import assert from 'node:assert/strict';
import {PieceDocument, rowWidth} from '../web/src/piece-document.js';
import {EditorRows, windowRows, windowUnits} from '../web/src/editor-rows.js';

function makeBook(text) {
  const book = new PieceDocument({length:text.length});
  for (let start = 0; start < text.length; start += 251) book.scan(text.slice(start, start + 251), start);
  return book;
}

test('windows use global line numbers and do not scan ordinary rows after a long line', () => {
  const text = 'a'.repeat(rowWidth + 1) + '\n' + '普通行\n'.repeat(100000);
  const book = makeBook(text);
  const original = book.lineEnd.bind(book);
  let calls = 0;
  book.lineEnd = line => { calls++; return original(line); };
  const rows = new EditorRows(book);
  assert.ok(calls < 5);
  assert.equal(rows.count, 100003);
  assert.deepEqual(rows.cuts, [rowWidth]);
  for (const n of [0, 1, 2, 50001, 99999, 100002]) {
    const area = rows.plan(n);
    assert.equal(area.last - area.first + 1, windowRows);
    const window = rows.project(area, text.slice(area.start, area.end));
    assert.equal(rows.line(n), n ? n-1 : 0);
    const local = window.local(rows.start(n));
    assert.equal(window.global(local), rows.start(n));
    assert.equal(window.text.slice(0,local).split('\n').length - 1, n - area.first);
  }
});

test('visual breaks honor surrogate pairs, window limits and source offsets on a megabyte line', async () => {
  const text = 'a'.repeat(rowWidth-1) + '😀'.repeat(530000) + '\nEnd';
  const source = {async read(start, length) {
    if (/[\uDC00-\uDFFF]/.test(text[start])) throw new Error('low surrogate');
    let end = start + length;
    if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
    return text.slice(start, end);
  }};
  const rows = new EditorRows(makeBook(text));
  for (const target of [0, 63, 511, 690, rows.count-1]) {
    const area = rows.plan(target);
    const window = rows.project(area, await rows.read(source, area));
    assert.ok(window.text.length <= windowUnits);
    assert.ok(window.text.isWellFormed());
    assert.ok(window.text.split('\n').length >= 100);
    assert.equal(window.text.split('\n').length, area.last-area.first+1);
    for (const pos of window.separators) {
      assert.equal(window.text[pos], '\n');
      assert.equal(window.global(pos), window.global(pos+1));
      assert.equal(window.local(window.global(pos)), pos+1);
    }
    for (let pos = window.start; pos <= window.end; pos += 127)
      assert.equal(window.global(window.local(pos)), pos);
  }
});

test('insertions spanning multiple pieces gain and lose visual breaks during undo, redo and rapid input', () => {
  const part = 'x'.repeat(rowWidth - 9);
  const original = part + '\n' + part + '\n' + part + '\n';
  const book = makeBook(original);
  const changes = [
    {rangeOffset:2*part.length+1, rangeLength:1, text:'abc'},
    {rangeOffset:part.length, rangeLength:1, text:''}
  ];
  book.change(changes);
  const rows = new EditorRows(book);
  assert.deepEqual(rows.cuts,[rowWidth, 2*rowWidth]);
  assert.deepEqual(rows.extra,[1,2]);
  const next = part + part + 'abc' + part + '\n';
  const window = rows.project(rows.plan(0),next);
  assert.equal(window.text.split('\n').length,4);
  window.shift([{rangeOffset:window.separators[1]-1, rangeLength:3, text:'好'},
    {rangeOffset:0, rangeLength:0, text:'注释😀'}]);
  assert.deepEqual(window.separators, [rowWidth+4]);
  assert.equal(window.global(rowWidth+5), rowWidth+4);
  assert.equal(window.global(next.length+3), next.length+2);
  book.history('undo');
  assert.deepEqual(new EditorRows(book).cuts, []);
  book.history('redo');
  assert.deepEqual(new EditorRows(book).cuts, rows.cuts);
});

test('random edits project exactly the same rows as a direct line-by-line model', () => {
  let text = ('a'.repeat(1400)+'\ntext\n').repeat(35);
  const book = makeBook(text);
  let seed = 97;
  const pick = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 300; i++) {
    const start = pick(text.length + 1), length = Math.min(pick(640), text.length-start);
    const value = ['\n','','b'.repeat(pick(1900)), '字'.repeat(pick(2600)) + '\nbody'][pick(4)];
    book.change([{rangeOffset:start, rangeLength:length, text:value}]);
    text = text.slice(0,start) + value + text.slice(start+length);
    const rows = new EditorRows(book);
    let row=0, offset=0;
    for (const [number,line] of text.split('\n').entries()) {
      for (let k=0; k < Math.max(1,line.length); k+=rowWidth) {
        assert.equal(rows.start(row),offset+k);
        assert.equal(rows.end(row),offset+Math.min(k+rowWidth,line.length));
        assert.equal(rows.line(row), number);
        assert.equal(rows.row(offset+k),row++);
      }
      offset += line.length + 1;
    }
    assert.equal(rows.count,row);
  }
});
