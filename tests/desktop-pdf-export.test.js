import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {savePDF} = require('../desktop/pdf-export.cjs');
const {PDFDocument, PDFName, PDFString} = require('pdf-lib');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-test-pdf-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  // Include both the atomic output and temporary index directory in cleanup checks.
  t.mock.method(os, 'tmpdir', () => dir);
  const file = path.join(dir, 'export.pdf');
  await fs.writeFile(file, 'original');
  return {dir, file};
}

function browser(count, print) {
  let batch = 0;
  const calls = [];
  return {
    calls,
    isDestroyed:() => false,
    async executeJavaScript(script) {
      if (script === 'window.beginPDFExport(true)') calls.push('begin');
      else if (script === 'window.finishPDFExport()') calls.push('finish');
      else {
        assert.equal(script, 'window.nextPDFExport()');
        calls.push('next');
        return {done:++batch > count};
      }
    },
    async printToPDF(options) {
      assert.equal(options.pageSize, 'A4');
      assert.equal(options.printBackground, true);
      calls.push('print');
      return print(batch);
    }
  };
}

// Buffer contents intentionally resemble indirect references and object
// delimiters. Renumbering must never touch arbitrary binary stream bytes.
const binary = Buffer.alloc(190000, '4 0 R\nendobj\nstream\n\0\xff', 'latin1');
const name = PDFName.of;
async function batch(index) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300 + index, 401]);
  const next = pdf.addPage([300 + index, 402]);
  page.drawText('Text ' + index, {x:12, y:80});
  next.drawText('More ' + index, {x:12, y:80});
  const shared = pdf.context.register(pdf.context.stream(binary));
  for (const item of [page, next]) item.node.set(name('Binary'), shared);
  const link = pdf.context.obj({Type:'Annot', Subtype:'Link', Rect:[12, 80, 160, 100],
    Contents:PDFString.of('Go to page 2 of ' + index), P:page.ref, Dest:[next.ref, 'Fit']});
  page.node.addAnnot(pdf.context.register(link));
  return Buffer.from(await pdf.save({useObjectStreams:index % 2 === 1}));
}

// Check the exact byte addresses independently. A forgiving PDF reader can
// reconstruct a broken cross-reference table and still return valid pages.
function checkOffsets(bytes) {
  const start = +bytes.subarray(-64).toString('latin1').match(/startxref\n(\d+)\n%%EOF/)[1];
  const marker = bytes.indexOf('stream\n', start) + 7;
  const header = bytes.subarray(start, marker).toString('ascii');
  const size = +header.match(/\/Size (\d+)/)[1];
  assert.equal(+header.match(/\/Length (\d+)/)[1], size * 11);
  assert.equal(bytes.readUInt16BE(marker + 9), 65535);
  for (let i = 1; i < size; i++) {
    const entry = marker + i * 11;
    assert.equal(bytes[entry], 1);
    const at = Number(bytes.readBigUInt64BE(entry + 1));
    const expected = i + ' 0 obj\n';
    assert.equal(bytes.subarray(at, at + expected.length).toString('ascii'), expected);
  }
}

test('one batch keeps the complete original Chromium PDF unchanged', async t => {
  const {dir, file} = await fixture(t);
  const source = await batch(1);
  const contents = browser(1, () => source);
  await savePDF(contents, file);
  assert.deepEqual(contents.calls, ['begin', 'next', 'print', 'next', 'finish']);
  assert.ok(source.equals(await fs.readFile(file)));
  assert.deepEqual(await fs.readdir(dir), ['export.pdf']);
});

test('drains each print before the next, preserving page order, references and streams', async t => {
  const {dir, file} = await fixture(t);
  const contents = browser(3, async index => {
    assert.equal(await fs.readFile(file, 'utf8'), 'original');
    const tmp = (await fs.readdir(dir)).find(n => n.endsWith('.tmp'));
    const written = (await fs.stat(path.join(dir, tmp))).size;
    assert.ok(written >= (index - 1) * binary.length, 'previous batch was buffered');
    return batch(index);
  });
  await savePDF(contents, file);
  assert.deepEqual(contents.calls, ['begin', 'next', 'print', 'next', 'print', 'next', 'print', 'next', 'finish']);
  assert.deepEqual(await fs.readdir(dir), ['export.pdf']);
  const bytes = await fs.readFile(file);
  checkOffsets(bytes);
  const doc = await PDFDocument.load(bytes, {throwOnInvalidObject:true});
  assert.equal(doc.getPageCount(), 6);
  for (let index = 1; index <= 3; index++) {
    const first = doc.getPage(index * 2 - 2), second = doc.getPage(index * 2 - 1);
    assert.deepEqual(first.getSize(), {width:300 + index, height:401});
    assert.deepEqual(second.getSize(), {width:300 + index, height:402});
    const link = first.node.Annots().lookup(0);
    assert.equal(link.get(name('P')), first.ref);
    assert.equal(link.get(name('Dest')).get(0), second.ref);
    assert.equal(link.get(name('Contents')).decodeText(), 'Go to page 2 of ' + index);
    assert.equal(first.node.get(name('Binary')), second.node.get(name('Binary')));
    assert.ok(binary.equals(first.node.lookup(name('Binary')).getContents()));
  }
});

test('failed batch, invalid print and external overwrite discard the partial file and indexes', async t => {
  const {dir, file} = await fixture(t);
  const source = await batch(1);
  for (const failure of ['print', 'parse', 'external']) {
    const contents = browser(3, async index => {
      if (index === 3) {
        if (failure === 'print') throw new Error('print failed');
        if (failure === 'parse') return Buffer.from('%PDF-1.7\n%%EOF\n');
        await fs.writeFile(file, 'external');
      }
      return source;
    });
    await assert.rejects(savePDF(contents, file));
    assert.equal(contents.calls.at(-1), 'finish');
    assert.equal(await fs.readFile(file, 'utf8'), failure === 'external' ? 'external' : 'original');
    assert.deepEqual(await fs.readdir(dir), ['export.pdf']);
  }
});

test('an empty native print never replaces a file, even on the single-batch path', async t => {
  const {dir, file} = await fixture(t);
  const contents = browser(1, () => Buffer.alloc(0));
  await assert.rejects(savePDF(contents, file), /Incomplete PDF/);
  assert.equal(contents.calls.at(-1), 'finish');
  assert.equal(await fs.readFile(file, 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(dir), ['export.pdf']);
});

test('an interrupted output stops printing and closes the index generator', async t => {
  const {dir, file} = await fixture(t);
  const source = await batch(1);
  const contents = browser(10, () => source);
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[1] === 'wx') {
      t.mock.method(handle, 'writeFile', async chunks => {
        let written = 0;
        for await (const chunk of chunks) {
          assert.ok(chunk.length <= 65536);
          written += chunk.length;
          if (written > binary.length) throw Object.assign(new Error('disk full'), {code:'ENOSPC'});
        }
      });
    }
    return handle;
  });
  await assert.rejects(savePDF(contents, file), /disk full/);
  assert.equal(contents.calls.at(-1), 'finish');
  assert.equal(contents.calls.filter(call => call === 'print').length, 1);
  assert.equal(await fs.readFile(file, 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(dir), ['export.pdf']);
});

test('PDF export cannot overwrite the Markdown file through the same path or a file alias', async t => {
  const {file,dir} = await fixture(t);
  const contents = browser(1, () => assert.fail('attempted to print over the source'));
  const source = path.join(dir,'source.md');
  await fs.link(file,source);
  await assert.rejects(savePDF(contents,file,file), /source document/);
  await assert.rejects(savePDF(contents,file,source), /source document/);
  if (process.platform !== 'win32') {
    const alias = path.join(dir,'alias.md');
    await fs.symlink(file,alias);
    await assert.rejects(savePDF(contents,file,alias), /source document/);
  }
  assert.equal(await fs.readFile(file,'utf8'),'original');
  assert.deepEqual(contents.calls,[]);
});
