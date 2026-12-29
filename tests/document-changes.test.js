import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const {applyDocumentChanges, decodeDocument, encodeDocument, fileHash, atomicSave} =
  createRequire(import.meta.url)('../desktop/files.cjs');

const change = (rangeOffset, rangeLength, text) => ({rangeOffset, rangeLength, text});
const batch = (beforeLength, length, ...changes) => ({beforeLength, length, changes});
const valid = [
  ['', '中文😀\n', [change(0, 0, '中文😀\n')]],
  ['中文😀\n', '', [change(0, 5, '')]],
  ['中😀文', '中😃文', [change(1, 2, '😃')]],
  ['🙂好\n👩‍💻', '🙂文\n👩‍🚀!', [change(9, 0, '!'), change(7, 2, '🚀'), change(2, 1, '文')]],
  ['a\u0301b', 'a\u0300b', [change(1, 1, '\u0300')]],
  ['ab', 'axyb', [change(1, 0, 'y'), change(1, 0, 'x')]],
  ['abc', 'ac', [change(1, 1, '')]],
  ['abc', 'abc', [change(2, 1, 'c'), change(0, 1, 'a')]],
  ['K', '\u212a', [change(0, 1, '\u212a')]], // canonically equal, byte-distinct
].map(([source, expected, changes]) => ({source, expected, message:batch(source.length, expected.length, ...changes)}));

const invalid = [
  batch(99, 4, change(0, 1, 'x')), // stale source
  batch(4, 99, change(0, 1, 'x')), // corrupt final length
  batch(4, 4),
  batch(4, 4, change(2, 1, 'x')), // splits the surrogate pair at the start
  batch(4, 4, change(1, 1, 'x')), // or end
  batch(4, 4, change(3, 1, 'x'), change(0, 4, '1234')), // overlaps
  batch(4, 4, change(0, 1, 'x'), change(3, 1, 'y')), // ascending
  batch(4, 4, change(4, 1, 'x')),
  batch(4, 4, change(3, 1, '\r')),
  batch(4, 4, change(false, 1, 'x')),
  batch(4, 4, change(0.5, 1, 'x')),
  batch(4, 4, change(-1, 1, 'x')),
  batch(4, 4, change(0, -1, '')),
  batch(4, 4, change(Number.MAX_SAFE_INTEGER, 1, 'x')),
  batch(4, 4, change(3, 1, 'x'), null),
].map(message => ({source:'中😀文', message}));

test('Electron applies UTF-16 edits atomically, including emoji and simultaneous replacements', () => {
  for (const {source, expected, message} of valid) assert.equal(applyDocumentChanges(source, message), expected);
  for (const {source, message} of invalid) assert.equal(applyDocumentChanges(source, message), null);
  assert.equal(applyDocumentChanges('a', batch(1, 1, change(0, 1, '\ud83d'))), null);
});

test('macOS accepts the same edit batches and resynchronizes before saving', {skip:process.platform !== 'darwin'}, async () => {
  // Exercise the app's Foundation buffer without starting AppKit or opening any windows.
  const read = name => fs.readFile(new URL(name, import.meta.url), 'utf8');
  const source = await read('../macos/main.swift');
  const buffer = source.match(/final class DocumentBuffer \{[\s\S]*?\n\}/)?.[0];
  assert.ok(buffer);
  const checks = await read('document-changes.swift');
  const result = spawnSync('swift', ['-e', 'import Foundation\n' + buffer + '\n' + checks], {
    input:JSON.stringify([...valid, ...invalid]), encoding:'utf8', timeout:60000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('100k lines can be edited, undone and saved with the original encoding and EOL', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-changes-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'notes.md');
  const source = '中文😀\n'.repeat(100000);
  const format = {encoding:'utf16be', bom:true, newline:'\r\n'};
  const original = encodeDocument(source, format);
  await fs.writeFile(file, original);
  const decoded = decodeDocument(original);
  assert.equal(decoded.text, source);
  assert.equal(await fileHash(file), decoded.hash);
  const n = source.length, end = '末尾';
  const first = applyDocumentChanges(source, batch(n, n + 2, change(n, 0, end)));
  const next = applyDocumentChanges(first, batch(n + 2, n + 1, change(n / 2, 2, '新'), change(0, 2, '标题')));
  assert.equal(next, '标题' + source.slice(2, n / 2) + '新' + source.slice(n / 2 + 2) + end);
  const reversed = applyDocumentChanges(next, batch(n + 1, n, change(n - 1, 2, ''), change(n / 2, 1, '中文'), change(0, 2, '中文')));
  assert.equal(reversed, source);
  const hash = await atomicSave(file, encodeDocument(next, decoded), decoded.hash);
  assert.equal(await fileHash(file), hash);
  const reloaded = decodeDocument(await fs.readFile(file));
  assert.deepEqual(reloaded, {...format, hash, text:next});
});

test('mixed line endings remain invalid regardless of order and location', () => {
  for (const text of ['a\nb\r', '\r\n\n', '\r\r\n', '\r\n\r', '\n\r\n', '\n\r', '\r\nx\ny\r\n'])
    assert.throws(() => decodeDocument(Buffer.from(text)), /混合换行/);
});
