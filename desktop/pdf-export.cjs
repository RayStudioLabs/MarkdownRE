const fs = require('node:fs/promises');
const {createReadStream} = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {atomicSave, fileHash} = require('./files.cjs');

const printOptions = {
  pageSize:'A4', printBackground:true,
  margins:{top:0.67, bottom:0.67, left:0.67, right:0.67}
};
const blockSize = 64 * 1024;

function* chunks(bytes) {
  for (let i = 0; i < bytes.length; i += blockSize) yield bytes.subarray(i, i + blockSize);
}

// PDFRef.of interns every distinct object number for the lifetime of the app.
// Keep the output numbers local to the batch. The parsed source still uses
// normal pdf-lib references, with numbering restarting in each Chromium PDF.
class OutputRef {
  constructor(number) {
    this.number = number;
    this.tag = number + ' 0 R';
  }
  sizeInBytes() { return this.tag.length; }
  copyBytesInto(bytes, offset) { return bytes.write(this.tag, offset, 'ascii'); }
}

// PDF 1.7 cross-reference stream, /W [1 8 2]. Eight-byte offsets also cover
// exports larger than the 10-digit limit of a classic xref table.
const entrySize = 11;
function entries(offsets) {
  const bytes = Buffer.alloc(offsets.length * entrySize);
  for (let i = 0; i < offsets.length; i++) {
    const at = i * entrySize;
    if (offsets[i] === null) bytes.writeUInt16BE(65535, at + 9); // free object 0
    else {
      bytes[at] = 1;
      bytes.writeBigUInt64BE(BigInt(offsets[i]), at + 1);
    }
  }
  return bytes;
}

// Adopt the batch's original /Pages tree as one child of the output root.
// Only walk references reachable from that tree. Remap dictionaries and
// arrays in place, leaving binary streams (including fonts/images) untouched.
async function* copyBatch(bytes, state) {
  const {PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFStream} = require('pdf-lib');
  const source = await PDFDocument.load(bytes, {updateMetadata:false, throwOnInvalidObject:true});
  const root = source.catalog.get(PDFName.of('Pages'));
  const count = source.getPageCount();
  if (!(root instanceof PDFRef) || !count) throw new Error('Invalid PDF page tree');
  const mapped = new Map();
  function remap(value) {
    if (value instanceof PDFRef) {
      if (!mapped.has(value)) mapped.set(value, new OutputRef(state.next++));
      return mapped.get(value);
    }
    if (value instanceof PDFDict) {
      for (const [key, child] of value.entries()) value.set(key, remap(child));
    } else if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i++) value.set(i, remap(value.get(i)));
    }
    return value;
  }

  const branch = remap(root);
  const offsets = [];
  // Map iteration also visits new references discovered along the way, in
  // output order. Shared resources and cycles are visited exactly once.
  for (const [ref, output] of mapped) {
    const object = source.context.lookup(ref);
    if (!object) throw new Error('Unresolved PDF reference');
    const stream = object instanceof PDFStream;
    if (stream) object.updateDict();
    const body = remap(stream ? object.dict : object);
    if (ref === root) body.set(PDFName.Parent, new OutputRef(2));
    const prefix = output.number + ' 0 obj\n';
    const suffix = stream ? '\nstream\n' : '\nendobj\n';
    const length = body.sizeInBytes();
    const data = Buffer.alloc(prefix.length + length + suffix.length);
    data.write(prefix, 0, 'ascii');
    if (body.copyBytesInto(data, prefix.length) !== length) throw new Error('Invalid PDF object length');
    data.write(suffix, prefix.length + length, 'ascii');
    offsets.push(state.offset);
    state.offset += data.length;
    yield* chunks(data);
    if (stream) {
      const contents = object.getContents();
      const end = Buffer.from('\nendstream\nendobj\n');
      state.offset += contents.length + end.length;
      yield* chunks(contents);
      yield end;
    }
  }
  state.pages += count;
  await fs.appendFile(state.kids, branch.tag + ' ', {mode:0o600});
  await fs.appendFile(state.xref, entries(offsets), {mode:0o600});
}

async function* printPDF(contents) {
  const next = async () => {
    const result = await contents.executeJavaScript('window.nextPDFExport()');
    if (typeof result?.done !== 'boolean') throw new Error('Invalid PDF export state');
    return !result.done;
  };
  const print = async () => {
    const bytes = await contents.printToPDF(printOptions);
    if (!Buffer.isBuffer(bytes) || bytes.toString('ascii', 0, 5) !== '%PDF-' ||
        !bytes.subarray(-1024).includes('%%EOF')) throw new Error('Incomplete PDF print job');
    return bytes;
  };
  if (!await next()) throw new Error('No pages to print');
  let first = await print();
  // Advance the DOM once before choosing the single-batch fast path. Never
  // request the next native PDF until the preceding bytes have been drained.
  if (!await next()) {
    yield* chunks(first);
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-pdf-'));
  try {
    const header = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
    const catalog = Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    const state = {next:3, pages:0, offset:header.length + catalog.length,
      kids:path.join(dir, 'kids'), xref:path.join(dir, 'xref')};
    yield header;
    yield catalog;
    yield* copyBatch(first, state);
    first = null;
    do {
      yield* copyBatch(await print(), state);
    } while (await next());

    // Both the list of batch roots and the cross-reference index can grow
    // with the document. Only their current read block is needed in memory.
    const pagesOffset = state.offset;
    const pages = Buffer.from('2 0 obj\n<< /Type /Pages /Count ' + state.pages + ' /Kids [');
    const end = Buffer.from('] >>\nendobj\n');
    yield pages;
    for await (const part of createReadStream(state.kids, {highWaterMark:blockSize})) {
      state.offset += part.length;
      yield part;
    }
    yield end;
    const xrefOffset = state.offset + pages.length + end.length;
    const size = state.next + 1;
    yield Buffer.from(state.next + ' 0 obj\n<< /Type /XRef /Size ' + size +
      ' /Root 1 0 R /W [1 8 2] /Length ' + size * entrySize + ' >>\nstream\n');
    yield entries([null, header.length, pagesOffset]);
    yield* createReadStream(state.xref, {highWaterMark:blockSize});
    yield entries([xrefOffset]);
    yield Buffer.from('\nendstream\nendobj\nstartxref\n' + xrefOffset + '\n%%EOF\n');
  } finally {
    await fs.rm(dir, {recursive:true, force:true});
  }
}

async function sameDocument(input, output) {
  if (path.resolve(input) === path.resolve(output)) return true;
  try {
    const a = await fs.stat(input,{bigint:true});
    const b = await fs.stat(output,{bigint:true});
    return a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function savePDF(contents, file, input) {
  if (input && await sameDocument(input,file)) throw new Error('Cannot export PDF over the source document');
  const previous = await fileHash(file);
  try {
    await contents.executeJavaScript('window.beginPDFExport(true)');
    await atomicSave(file, printPDF(contents), previous);
  } finally {
    if (!contents.isDestroyed()) await contents.executeJavaScript('window.finishPDFExport()').catch(() => {});
  }
}

module.exports = {savePDF};
