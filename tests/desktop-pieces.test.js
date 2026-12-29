import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {DocumentSession, openDocumentFile} = require('../desktop/document-cache.cjs');
const {atomicSave, encodeDocument, fileHash} = require('../desktop/files.cjs');
const page = 256 * 1024;
const format = {encoding:'utf16be', bom:true, newline:'\r\n'};
const sourceId = 'test-source';

async function fixture(t, initial = '') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-pieces-'));
  const file = path.join(dir, 'note.md');
  const doc = new DocumentSession({text:initial, format});
  t.after(async () => {
    await doc.settled();
    await doc.source?.close();
    await fs.rm(dir, {recursive:true, force:true});
  });
  return {dir, file, doc};
}

function edit(version, tail, append, pieces, extra = {}) {
  let length = 0;
  for (let i = 1; i < pieces.length; i += 2) length += pieces[i];
  return {type:'editSource', sourceId, version, tail, append, pieces, length, ...extra};
}

test('paged file edits, reads and save barriers use one ordered logical UTF-16 version', async t => {
  const {dir, file, doc} = await fixture(t);
  const original = '中😀\n' + 'x'.repeat(page * 3) + '尾\n';
  await fs.writeFile(file, encodeDocument(original, format));
  doc.replace(await openDocumentFile(file, dir));
  const tail = original.length;
  if (doc.source) assert.deepEqual(doc.content, {source:{id:doc.source.id, length:tail}});
  const id = doc.source?.id || sourceId;
  const inserted = '头'.repeat(page - 1) + '😀\n';
  const parts = [tail, inserted.length, tail - 2, 2, 0, tail - 2];
  const first = doc.editSource(edit(1, tail, inserted, parts, {sourceId:id, promote:!doc.source}), dir);
  // Do not wait for the append before requesting a read/save and an undo.
  const read = doc.sourceSnapshot(id, 1);
  const save = doc.capture({sourceId:id, version:1});
  const nextTail = tail + inserted.length;
  const undo = doc.editSource(edit(2, nextTail, '', [0, 1, 1, tail - 1], {sourceId:id}));
  await Promise.all([first, undo]);
  const snapshot = await read;
  const saved = await save;
  const expected = inserted + original.slice(-2) + original.slice(0, -2);
  assert.equal(snapshot, saved.state);
  assert.equal(snapshot.length, expected.length);
  assert.equal((await snapshot.read(0, page)).length, page - 1);
  assert.equal(await snapshot.read(page - 1, 7), '😀\n尾\n中');
  await assert.rejects(snapshot.read(page, 1), RangeError);
  await assert.rejects(snapshot.read(0, page + 1), RangeError);
  await assert.rejects(snapshot.text(0, page), RangeError);
  await assert.rejects(snapshot.text(page, 1), RangeError);
  // Explicit cross-page copy selection only. No system clipboard is accessed.
  assert.equal(await snapshot.text(17, page * 2), expected.slice(17, page * 2 + 17));
  assert.equal(doc.dirty, false);
  assert.equal(doc.text, undefined);
  assert.equal(doc.savedText, undefined);
  assert.equal(await doc.source.text(), original);
  assert.deepEqual(doc.content.source, {id, length:tail, version:2, tail:nextTail, pieces:[0, tail]});
  await assert.rejects(doc.sourceSnapshot('foreign', 2));
  await assert.rejects(doc.sourceSnapshot(id, 1));
  await assert.rejects(doc.source.read(0, 2, 1));
  await assert.rejects(doc.capture({text:''}));

  let pages = 0;
  async function* saving() {
    for await (const bytes of saved.state.encoded(format)) {
      if (++pages === 2) {
        await doc.editSource(edit(3, nextTail, 'extra', [nextTail, 5], {sourceId:id}));
        assert.equal(await doc.source.text(), 'extra');
      }
      yield bytes;
    }
  }
  const hash = await atomicSave(file, saving(), doc.format.hash);
  assert.ok(pages > 3);
  doc.saved(saved);
  assert.ok(doc.dirty, 'a newer edit must stay dirty while an older snapshot finishes saving');
  assert.ok((await fs.readFile(file)).equals(encodeDocument(expected, format)));
  assert.equal(await fileHash(file), hash);
  await doc.editSource(edit(4, nextTail + 5, '', parts, {sourceId:id}));
  assert.equal(doc.dirty, false, 'undo back to saved pieces');
  await doc.editSource(edit(5, nextTail + 5, '', [], {sourceId:id}));
  assert.equal(doc.source.length, 0);
  assert.equal(await doc.source.read(0, 0), '');
  await atomicSave(file, doc.source.encoded(format), hash);
  assert.deepEqual(await fs.readFile(file), Buffer.from([0xfe, 0xff]));
  await fs.writeFile(file, 'external');
  await assert.rejects(atomicSave(file, doc.source.encoded(format), hash));
  assert.equal(await fs.readFile(file, 'utf8'), 'external');
});

test('promotion preserves earlier unsaved edits, detects a concurrent save and supports anonymous-file fallback', async t => {
  const {dir, doc} = await fixture(t, 'a');
  const changed = doc.changed({beforeLength:1, length:3, changes:[{rangeOffset:1, rangeLength:0, text:'😀'}]});
  const paste = '字\n'.repeat(page) + '😀';
  const missing = path.join(dir, 'missing');
  const promote = doc.editSource(edit(1, 3, paste, [0, 3 + paste.length], {promote:true}), missing);
  await Promise.all([changed, promote]);
  assert.equal(await doc.source.text(), 'a😀' + paste);
  const tail = 3 + paste.length;
  await doc.editSource(edit(2, tail, '', [0, 3]));
  assert.equal(doc.dirty, true);
  assert.equal(await doc.source.text(), 'a😀');
  assert.deepEqual(await fs.readdir(dir), []);
  await doc.source.close();

  doc.replace({text:'a', format});
  await doc.changed({text:'a😀'});
  doc.saving = {snapshot:await doc.capture({text:'a😀'})};
  await doc.editSource(edit(1, 3, paste, [3, paste.length, 0, 3], {promote:true}), dir);
  doc.saved(doc.saving.snapshot);
  assert.equal(doc.dirty, true);
  await doc.editSource(edit(2, tail, '', [0, 3]));
  assert.equal(doc.dirty, false);
});

test('invalid edits leave all committed bytes and versions available for a same-version retry', async t => {
  const {dir, doc} = await fixture(t, 'A😀Z');
  const promote = edit(1, 4, '字', [0, 5], {promote:true});
  await assert.rejects(doc.editSource({...promote, tail:3}, dir));
  assert.equal(doc.text, 'A😀Z');
  assert.ok(doc.dirty);
  await assert.rejects(doc.capture({text:'A😀Z'}));
  await doc.editSource(promote, dir);
  const previous = doc.content.source;
  const valid = edit(2, 5, '😀', [5, 2, 0, 5]);
  for (const bad of [
    {sourceId:'wrong'}, {version:1}, {version:3}, {version:'2'}, {tail:3}, {tail:'5'},
    {promote:true}, {promote:1}, {length:0}, {length:-1}, {length:Infinity},
    {append:null}, {append:'\r\n'}, {append:'\ud800Z'}, {pieces:null},
    {pieces:[0]}, {pieces:[0, 7, 3, 0]}, {pieces:[0.5, 7]}, {pieces:[-1, 7]},
    {pieces:[0, 7.5]}, {pieces:[1, 7]}, {pieces:[2, 3, 0, 4]},
    {pieces:[0, 2, 2, 5]}, {pieces:[0, 6, 6, 1]}, {pieces:[6, 1, 0, 5, 0, 1]}
  ]) {
    await assert.rejects(doc.editSource({...valid, ...bad}), RangeError);
    assert.deepEqual(doc.content.source, previous);
    assert.equal(await doc.source.text(), 'A😀Z字');
    await assert.rejects(doc.capture({sourceId, version:1}));
  }
  const late = doc.editSource(edit(3, 7, '', [0, 4]));
  const retry = doc.editSource(valid);
  const captured = doc.capture({sourceId, version:2});
  await assert.rejects(late);
  await retry;
  assert.equal(await (await captured).state.text(), '😀A😀Z字');
  await assert.rejects(doc.capture({sourceId, version:1}));
});

test('short writes, interrupted appends and a shorter retry never alter committed characters', async t => {
  const {dir, doc} = await fixture(t, '文😀');
  const open = fs.open;
  let handle;
  t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args);
    if (args[1] === 'wx+' && path.dirname(args[0]) === dir) handle = file;
    return file;
  });
  await doc.editSource(edit(1, 3, 'A', [0, 4], {promote:true}), dir);
  if (process.platform === 'win32' && (!handle || handle.fd < 0)) {
    t.skip('No anonymous file handle for simulating a short physical write');
    return;
  }
  const snapshot = await doc.capture({sourceId, version:1});
  doc.saved(snapshot);
  const write = handle.write.bind(handle);
  let calls = 0;
  t.mock.method(handle, 'write', async (bytes, offset, length, position) => {
    if (++calls === 2) throw Object.assign(new Error('interrupted'), {code:'ENOSPC'});
    return write(bytes, offset, Math.min(5, length), position);
  });
  const failed = doc.editSource(edit(2, 4, 'four', [0, 8]));
  const after = doc.editSource(edit(3, 8, '!', [0, 9]));
  await assert.rejects(failed, /interrupted/);
  await assert.rejects(after, RangeError);
  assert.equal(doc.dirty, true, 'an unacknowledged edit blocks a clean close');
  assert.equal(await doc.source.text(), '文😀A');
  await assert.rejects(doc.capture({sourceId, version:1}));
  await doc.editSource(edit(2, 4, '好', [0, 5]));
  assert.equal(await doc.source.text(), '文😀A好');
  await doc.editSource(edit(3, 5, '１２３😀', [0, 10]));
  assert.equal(await doc.source.text(), '文😀A好１２３😀');
  assert.equal(await snapshot.state.text(), '文😀A');
});

test('fragmented reads match a direct string model through repeated random edits', async t => {
  const {dir, doc} = await fixture(t);
  let seed = 123456;
  const random = max => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max);
  const tokens = ['😀', '汉', 'A', '\n', '字', '𝄞'];
  const pieces = [];
  let expected = [], tail = 0;
  for (let version = 1; version <= 160; version++) {
    const at = random(expected.length + 1);
    const remove = random(3) === 0 ? 1 : 0;
    const insert = tokens[random(tokens.length)];
    expected.splice(at, remove, insert);
    pieces.splice(at * 2, remove * 2, tail, insert.length);
    await doc.editSource(edit(version, tail, insert, pieces, {promote:version === 1}), dir);
    tail += insert.length;
    const full = expected.join('');
    const start = expected.slice(0, random(expected.length + 1)).join('').length;
    const units = random(full.length - start + 1);
    let end = start + units;
    if (/[\ud800-\udbff]/.test(full[end - 1])) end--;
    assert.equal(await doc.source.read(start, units, version), full.slice(start, end));
  }
  assert.equal(await doc.source.text(), expected.join(''));
});

test('staging is private, ordered and reversible, even after a malformed final manifest', async t => {
  for (const memory of [false, true]) {
    const {dir, doc} = await fixture(t, 'A😀B');
    const initial = edit(1, 4, '', [0,4], {promote:true});
    const promotion = doc.editSource(initial, memory ? path.join(dir, 'missing') : dir);
    const chunk = {sourceId, version:1, token:42, offset:0, text:'😀\n'};
    const first = doc.stageSource(chunk);
    await Promise.all([first, promotion]);
    const previous = await doc.capture({sourceId, version:1});
    assert.equal(await previous.state.text(), 'A😀B');
    assert.equal(doc.dirty, false);
    for (const wrong of [
      {offset:0}, {offset:4}, {version:2}, {token:7}, {sourceId:'other'}, {text:'\r'},
      {text:''}, {text:'\udfff'}, {text:'\ud800'}, {text:'x'.repeat(65537)}
    ]) await assert.rejects(doc.stageSource({...chunk, offset:3, ...wrong}));
    assert.equal(doc.rejectedEdit, null);
    await doc.abortSource({sourceId:'other', token:42});
    await doc.abortSource({sourceId, token:43});
    await doc.stageSource({...chunk, offset:3, text:'z'.repeat(65536)});
    await doc.abortSource(chunk);
    await doc.stageSource({...chunk, token:43});
    await doc.abortSource(chunk); // a late abort must not cancel the next edit
    await doc.stageSource({...chunk, token:43, offset:3, text:'末'});
    const publish = edit(2, 4, '', [0,1,4,4,3,1], {staged:43,stagedLength:4});
    for (const wrong of [
      {append:'?'}, {staged:42}, {stagedLength:3}, {stagedLength:6},
      {pieces:[5,1],length:1}, {pieces:[4,1],length:1}, {pieces:[4,5],length:5}
    ]) {
      await assert.rejects(doc.editSource({...publish, ...wrong}));
      assert.equal(doc.source.version, 1);
      assert.equal(await doc.source.text(), 'A😀B');
      await assert.rejects(doc.capture({sourceId, version:1}));
    }
    await doc.editSource(publish);
    assert.equal(await doc.source.text(), 'A😀\n末B');
    assert.equal(await previous.state.text(), 'A😀B');
    assert.equal(doc.source.describe().tail, 8);
    assert.ok(doc.dirty);
    await doc.editSource(edit(3, 8, '', [0,4]));
    assert.equal(doc.dirty, false);
    assert.deepEqual(await fs.readdir(dir), []);
  }
});
