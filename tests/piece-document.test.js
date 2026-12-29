import test from 'node:test';
import assert from 'node:assert/strict';
import {PieceDocument} from '../web/src/piece-document.js';
import {documentSource} from '../web/src/document-source.js';

function fixture(original) {
  let log = original;
  const book = new PieceDocument({length:original.length});
  for (let i = 0; i < original.length; i += 17) book.scan(original.slice(i, i + 17), i);
  const verify = (expected, packet) => {
    if (packet) {
      assert.equal(packet.tail, log.length);
      log += packet.append;
    }
    let text = '';
    for (let i = 0; i < book.pieces.length; i += 2) {
      const start = book.pieces[i], length = book.pieces[i+1];
      text += log.slice(start, start + length);
    }
    assert.ok(text === expected);
    assert.equal(text.length, book.length);
    const lines = text.split('\n');
    assert.equal(book.lines, lines.length);
    let offset = 0;
    for (let n = 0; n < lines.length; n++) {
      assert.equal(book.offsetAt(n), offset);
      assert.equal(book.lineAt(offset), n);
      offset += lines[n].length;
      assert.equal(book.lineEnd(n), offset);
      assert.equal(book.lineAt(offset++), n);
    }
  };
  return {book, verify};
}
const edit = (rangeOffset, rangeLength, text) => ({rangeOffset, rangeLength, text});

test('random global edits, undo, redo and line positions agree with a full-string oracle', () => {
  const original = 'Hello 🌱\n\n跨页测试\n'.repeat(200);
  const {book, verify} = fixture(original);
  const history = [original];
  let seed = 1279;
  const next = max => (seed = (seed * 48271) % 2147483647) % max;
  for (let i = 0; i < 400; i++) {
    let text = history.at(-1);
    const offsets = [0];
    for (const c of text) offsets.push(offsets.at(-1) + c.length);
    const a = next(offsets.length);
    const start = offsets[a], end = offsets[Math.min(offsets.length - 1, a + next(14))];
    const value = ['中\n文\n','😃','e\u0301','\n','', '123','😀😃❤️\n💚'][next(7)];
    text = text.slice(0, start) + value + text.slice(end);
    verify(text, book.change([edit(start, end - start, value)]));
    history.push(text);
  }
  for (let i = history.length-2; i >= 0; i--) verify(history[i], book.history('undo').change);
  for (const value of history.slice(1)) verify(value, book.history('redo').change);
  const batch = [edit(25, 0, 'xyz'), edit(3, 0, '2'), edit(3, 0, '1')];
  const old = history.at(-1);
  verify(old.slice(0,3)+'12'+old.slice(3,25)+'xyz'+old.slice(25), book.change(batch));
});

test('a 100k-line paste can be undone and redone without resending or retaining the original text', () => {
  const {book, verify} = fixture('');
  const original = '正文 😀\n'.repeat(100000);
  verify(original, book.change([edit(0,0,original)]));
  for (let i=0; i<300; i++) book.change([edit(book.length,0,'a')], {group:true, now:i*20});
  assert.deepEqual(book.pieces, [0,original.length + 300]);
  assert.ok(JSON.stringify(book.undo).length < 1000);
  assert.equal(book.history('undo').change.append, '');
  assert.equal(book.length, original.length);
  assert.equal(book.history('undo').change.append, '');
  verify('', {tail:original.length, append:'a'.repeat(300)});
  assert.equal(book.history('redo').change.append, '');
  verify(original);
  verify('replacement', book.change([edit(0,original.length,'replacement')]));
  assert.equal(book.history('redo'), undefined);
  assert.throws(() => book.change([edit(3,4,''),edit(2,2,'')]));
});

test('source writes are versioned and retryable, old range replies never overwrite new edits', async () => {
  const sent = [], errors = [];
  const source = documentSource({id:'draft',length:3,promote:true}, (type,m) => sent.push({type,...m}), ()=>'bad', e=>errors.push(e));
  source.book.scan('abc',0);
  const stale = source.read(0,2);
  source.change([edit(1,0,'字')]);
  source.receive({type:'sourceRange',sourceId:'draft',request:sent[0].request,text:'ab'});
  await assert.rejects(stale);
  assert.equal(sent[1].promote, true);
  assert.equal(sent[1].append, '字');
  assert.deepEqual(sent[1].pieces,[0,1,3,1,1,2]);
  source.receive({type:'sourceEdited',sourceId:'draft',version:1,error:'full'});
  assert.equal(source.canRetry,true);
  assert.throws(()=>source.change([edit(0,0,'A')]));
  source.retry();
  assert.equal(sent[2].version, 1);
  source.receive({type:'sourceEdited',sourceId:'draft',version:1});
  assert.deepEqual(errors,['full',null]);
  assert.equal(source.pendingWrites,0);
  source.history('undo');
  assert.deepEqual(sent[3].pieces,[0,3]);
  assert.equal(sent[3].append,'');
  assert.equal(sent[3].promote,undefined);
});

test('typing over a selection and successive IME candidates each undo as one gesture', () => {
  const {book, verify} = fixture('abc');
  verify('x', book.change([edit(0,3,'x')], {group:true,now:0}));
  verify('xy', book.change([edit(1,0,'y')], {group:true,now:1}));
  verify('xyn', book.change([edit(2,0,'n')], {group:'composition',now:2}));
  verify('xyni', book.change([edit(2,1,'ni')], {group:'composition',now:500}));
  verify('xy你', book.change([edit(2,2,'你')], {group:'composition',now:2200}));
  verify('xy',book.history('undo').change);
  verify('abc',book.history('undo').change);
});

test('multi-cursor paste writes one physical copy and restores repeated logical ranges', () => {
  const {book, verify} = fixture('A\nB');
  const paste = '多处😀\n'.repeat(3000);
  const expected = paste + 'A\n' + paste + 'B';
  const packet = book.change([edit(2,0,paste), edit(0,0,paste)]);
  assert.equal(packet.append, paste);
  verify(expected, packet);
  const reopened = new PieceDocument({length:book.length, version:book.version, pieces:book.pieces, tail:book.tail});
  reopened.scan(expected.slice(0,paste.length+22),0);
  reopened.scan(expected.slice(paste.length+22),paste.length+22);
  assert.equal(reopened.lines,book.lines);
  for (let i = 0; i < book.lines; i++) assert.equal(reopened.offsetAt(i),book.offsetAt(i));
  verify('A\nB',book.history('undo').change);
  verify(expected,book.history('redo').change);
});

test('short paste text is physically shared even across hundreds of cursors', () => {
  const text = 'a\n'.repeat(512), paste = 'x'.repeat(512);
  const {book,verify} = fixture(text);
  const changes = Array.from({length:512}, (_,i) => edit(i*2,0,paste)).reverse();
  const change = book.change(changes);
  assert.equal(change.append.length,paste.length);
  verify((paste+'a\n').repeat(512),change);
  verify(text,book.history('undo').change);
});

test('staging grows the LF index by fixed pages and abort drops all uncommitted pages', () => {
  const {book, verify} = fixture('before\n');
  const first = book.breaks.pages[0];
  const pending = book.stage([edit(book.length,0,'')]);
  const chunk = '\n'.repeat(65536);
  for (let i = 0; i < 8; i++) pending.append(chunk);
  assert.equal(book.breaks.pages[0], first);
  assert.ok(book.breaks.pages.every(page => page.byteLength <= 65536));
  assert.equal(book.breaks.pages.length, 33);
  pending.abort();
  assert.equal(book.breaks.pages.length, 1);
  assert.equal(book.breaks.size, 1);
  verify('before\n');
  verify('before\na\nb', book.change([edit(book.length,0,'a\nb')]));
});

test('restoring shuffled and overlapping pieces indexes each physical newline once', () => {
  const original = ('x\n'.repeat(30000) + 'a'.repeat(2500) + '\n').repeat(2);
  const pieces = [62000,52000, 0,80000, 1,42, 3000,19000, 60000,65002, 0,80000];
  let text = '';
  for (let i = 0; i < pieces.length; i += 2) text += original.slice(pieces[i],pieces[i] + pieces[i+1]);
  const book = new PieceDocument({length:text.length, tail:original.length, pieces});
  for (let i = 0; i < text.length; i += 16371) book.scan(text.slice(i,i+16371), i);
  assert.equal(book.breaks.size, 60002);
  let line = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n',i+1)) {
    assert.equal(book.lineAt(i), line);
    assert.equal(book.offsetAt(++line), i+1);
  }
  assert.equal(book.lines, line + 1);
});

test('LF offsets above 32 bits promote only their own page', () => {
  const from = 0xffffffff - 16390;
  const book = new PieceDocument({length:20000, pieces:[from,20000], tail:from + 20000});
  book.scan('\n'.repeat(20000), 0);
  assert.ok(book.breaks.pages[0] instanceof Uint32Array);
  assert.ok(book.breaks.pages[1] instanceof Float64Array);
  for (const i of [0,1,16383,16384,16389,16390,16391,19999,20000]) {
    assert.equal(book.offsetAt(i), i);
    assert.equal(book.lineAt(i), i);
  }
});
