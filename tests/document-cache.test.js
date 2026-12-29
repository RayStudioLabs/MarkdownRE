import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const require = createRequire(import.meta.url);
const {openDocumentFile} = require('../desktop/document-cache.cjs');
const {atomicSave, decodeDocument, encodeDocument, fileHash} = require('../desktop/files.cjs');
const minimum = 1024 * 1024, page = 256 * 1024, chunk = 128 * 1024;

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-cache-'));
  const file = path.join(directory, 'source.md'), copy = path.join(directory, 'copy.md');
  t.after(() => fs.rm(directory, {recursive:true, force:true}));
  async function open(data) {
    await fs.writeFile(file, data);
    return openDocumentFile(file, directory);
  }
  return {directory, file, copy, open};
}

// Some Windows filesystems cannot remove open files. The application must
// fall back to its normal reader without ever storing plaintext by name.
function cached(t, result, expected) {
  if (!result.source && process.platform === 'win32') {
    assert.equal(result.text, expected);
    t.diagnostic('Unnamed temporary files unavailable. Verified full-text fallback.');
    return false;
  }
  assert.ok(result.source);
  assert.equal('text' in result, false);
  assert.equal(result.source.length, expected.length);
  assert.equal(typeof result.source.id, 'string');
  return true;
}

test('only original files at least 1 MiB use a private snapshot', async t => {
  const {directory, file, open} = await fixture(t);
  const small = await open('x'.repeat(minimum - 1));
  assert.equal(small.source, undefined);
  assert.equal(small.text.length, minimum - 1);
  const text = 'y'.repeat(minimum);
  const result = await open(text);
  if (cached(t, result, text)) {
    const {source} = result;
    try {
      if (process.platform !== 'win32') assert.deepEqual(await fs.readdir(directory), ['source.md']);
      assert.deepEqual(Object.keys(source).sort(), ['id', 'length']);
      assert.equal(await source.read(0, 10), 'yyyyyyyyyy');
    } finally { await source.close(); }
    await assert.rejects(source.read(0, 1));
  }
  assert.deepEqual(await fs.readdir(directory), ['source.md']);
  const fallback = await openDocumentFile(file, path.join(directory, 'unavailable'));
  assert.equal(fallback.text, text);
  assert.deepEqual(fallback.format, result.format);
  assert.deepEqual(await fs.readdir(directory), ['source.md']);
});

test('ranges use UTF-16 offsets, never cross surrogate boundaries and reject bad requests', async t => {
  const {open} = await fixture(t);
  const text = '中'.repeat(page - 1) + '😀Y' + 'z'.repeat(minimum);
  const result = await open(text);
  if (!cached(t, result, text)) return;
  const {source} = result;
  try {
    assert.equal(await source.read(0, page), text.slice(0, page - 1));
    assert.equal(await source.read(page - 1, 1), '');
    assert.equal(await source.read(page - 1, 2), '😀');
    assert.equal(await source.read(page + 1, 1), 'Y');
    assert.equal(await source.read(text.length, 0), '');
    for (const [start, length] of [[-1, 1], [0, -1], [page, 0], [page, 2], [text.length, 1],
      [1.1, 2], ['0', 1], [0, 0.5], [0, page + 1], [Number.MAX_SAFE_INTEGER, 1], [NaN, 0]])
      await assert.rejects(source.read(start, length), RangeError);
    assert.equal(await source.text(), text);
  } finally { await source.close(); }
});

for (const encoding of ['utf8', 'utf16le', 'utf16be']) {
  test(encoding + ' snapshots preserve BOM, CR/LF/CRLF, emoji and original bytes on save', async t => {
    const {open, copy, file} = await fixture(t);
    const unit = encoding === 'utf8' ? 1 : 2;
    for (const bom of encoding === 'utf8' ? [false, true] : [true]) {
      for (const newline of ['\n', '\r', '\r\n']) {
        const signature = bom ? (unit === 1 ? 3 : 2) : 0;
        const prefix = 'x'.repeat((chunk - signature) / unit - 1);
        // Split a multi-byte character or a CRLF across an input chunk.
        const text = prefix + (newline === '\r\n' ? '\n😀' : '😀\n') + '中文😀\n'.repeat(100_000) + 'e\u0301\n';
        const format = {encoding, bom, newline};
        const bytes = encodeDocument(text, format);
        const result = await open(bytes);
        assert.deepEqual(result.format, {...format, hash:await fileHash(file)});
        if (!cached(t, result, text)) return;
        const {source} = result;
        try {
          assert.equal(await source.text(), text);
          const hash = await atomicSave(copy, source.encoded(result.format), await fileHash(copy));
          assert.equal(hash, result.format.hash);
          assert.deepEqual(await fs.readFile(copy), bytes);
        } finally { await source.close(); }
      }
    }
  });
}

test('source remains stable after external replacement and concurrent reads or saves', async t => {
  const {open, file, copy} = await fixture(t);
  const text = 'line 😀\n'.repeat(120_000);
  const result = await open(text);
  if (!cached(t, result, text)) return;
  const {source, format} = result;
  try {
    await fs.writeFile(file, 'external');
    const [last, hash, full, first] = await Promise.all([
      source.read(source.length - 8, 8), atomicSave(copy, source.encoded(format), null),
      source.text(), source.read(0, 8)
    ]);
    assert.equal(last, text.slice(-8));
    assert.equal(first, text.slice(0, 8));
    assert.equal(hash, format.hash);
    assert.equal(full, text);
    await assert.rejects(atomicSave(file, source.encoded(format), format.hash));
    assert.equal(await fs.readFile(file, 'utf8'), 'external');
  } finally { await source.close(); }
});

test('mixed line endings and incomplete UTF sequences are rejected across chunk boundaries', async t => {
  const {open, directory} = await fixture(t);
  const bytes = Buffer.alloc(minimum, 0x78);
  for (const input of [
    Buffer.concat([Buffer.from('\r\n'), bytes, Buffer.from('\n')]),
    Buffer.concat([bytes, Buffer.from('\r\n'), bytes, Buffer.from('\r')]),
    Buffer.concat([bytes, Buffer.from([0xf0, 0x9f, 0x94])]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), bytes, Buffer.from([0x11])]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), bytes, Buffer.from([0xd8, 0x00])])
  ]) {
    assert.throws(() => decodeDocument(input), /混合换行|文件编码/);
    await assert.rejects(open(input), /混合换行|文件编码/);
    assert.deepEqual(await fs.readdir(directory), ['source.md']);
  }
});

test('an interrupted streamed save never replaces the original document', async t => {
  const {file, directory} = await fixture(t);
  await fs.writeFile(file, 'original');
  async function* broken() {
    yield Buffer.from('first page');
    throw new Error('missing page');
  }
  await assert.rejects(atomicSave(file, broken(), await fileHash(file)), /missing page/);
  assert.equal(await fs.readFile(file, 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(directory), ['source.md']);
});

test('macOS preview cache preserves Unicode, ranges, file snapshots and save format', {skip:process.platform !== 'darwin'}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-cache-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const read = url => fs.readFile(new URL(url, import.meta.url), 'utf8');
  const source = await read('../macos/DocumentCache.swift');
  const checks = await read('document-cache.swift');
  const result = spawnSync('swift', ['-'], {
    cwd:dir, env:{...process.env, TMPDIR:dir}, input:source + '\n' + checks, encoding:'utf8', timeout:60000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
