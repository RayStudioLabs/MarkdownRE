const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {constants} = require('node:buffer');
const {documentDecoder, decodeDocument, encodeDocument} = require('./files.cjs');

const minBytes = 1024 * 1024;
const maxRange = 256 * 1024; // UTF-16 code units, matching Monaco and JS strings
const chunkBytes = 128 * 1024;

async function privateFile(directory) {
  // No document content is written until the name has been removed. If the
  // filesystem cannot unlink an open file, use the normal in-memory reader.
  const name = path.join(directory, 'markdownre-' + randomUUID() + '.tmp');
  let file;
  try {
    file = await fs.open(name, 'wx+', 0o600);
    await fs.unlink(name);
    return file;
  } catch {
    if (file) {
      await file.close();
      await fs.unlink(name).catch(() => {});
    }
    return null;
  }
}

async function readExactly(file, bytes, position) {
  let offset = 0;
  while (offset < bytes.length) {
    const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, position + offset);
    if (!bytesRead) throw new Error('文件在保存前再次发生变化，请重试。');
    offset += bytesRead;
  }
}

// The handle and all writes stay in the main process. Readers use explicit
// positions, so concurrent preview requests and Save As cannot shift one another.
class DocumentSource {
  #file;
  constructor(file, length) {
    this.#file = file;
    this.id = randomUUID();
    this.length = length;
  }
  async read(start, length) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 ||
        length < 0 || length > maxRange || start > this.length - length)
      throw new RangeError('Invalid document range');
    if (start === this.length) return '';
    // Even a zero-length request must start on a code point boundary.
    const bytes = Buffer.allocUnsafe(2 * Math.max(1, length));
    await readExactly(this.#file, bytes, start * 2);
    const first = bytes.readUInt16LE(0);
    if (first >= 0xdc00 && first <= 0xdfff) throw new RangeError('Invalid document offset');
    const last = bytes.readUInt16LE(bytes.length - 2);
    if (length && last >= 0xd800 && last <= 0xdbff) length--;
    return bytes.toString('utf16le', 0, length * 2);
  }
  async *pages() {
    for (let start = 0; start < this.length;) {
      const page = await this.read(start, Math.min(this.length - start, maxRange));
      yield page;
      start += page.length;
    }
  }
  async text() {
    if (this.length > constants.MAX_STRING_LENGTH) throw new RangeError('Document exceeds the editor string limit');
    let text = '';
    for await (const page of this.pages()) text += page;
    return text;
  }
  async *encoded(format) {
    const rest = {...format, bom:false};
    for await (const page of this.pages()) {
      yield encodeDocument(page, format);
      format = rest;
    }
  }
  close() { return this.#file.close(); }
}

async function buildSnapshot(input, info, file) {
  const hash = createHash('sha256');
  let decoder, length = 0;
  async function* pages() {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    for (let position = 0; position < info.size;) {
      const chunk = buffer.subarray(0, Math.min(chunkBytes, info.size - position));
      await readExactly(input, chunk, position);
      position += chunk.length;
      hash.update(chunk);
      decoder ||= documentDecoder(chunk);
      const part = decoder.decode(chunk, position < info.size);
      length += part.length;
      yield Buffer.from(part, 'utf16le');
    }
  }
  await file.writeFile(pages());
  const after = await input.stat();
  if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs)
    throw new Error('文件在保存前再次发生变化，请重试。');
  return {source:new DocumentSource(file, length), format:{...decoder.format(), hash:hash.digest('hex')}};
}

async function openDocumentFile(pathname, directory = os.tmpdir()) {
  const input = await fs.open(pathname, 'r');
  let file;
  try {
    const info = await input.stat();
    if (info.isFile() && info.size >= minBytes) file = await privateFile(directory);
    if (file) {
      try {
        const result = await buildSnapshot(input, info, file);
        file = null; // ownership transferred to the document
        return result;
      } catch (error) {
        // A full temporary volume must not prevent opening an otherwise valid
        // document. Positional reads have left the input cursor at byte zero.
        if (!['ENOSPC', 'EDQUOT', 'EFBIG'].includes(error.code)) throw error;
        await file.close();
        file = null;
      }
    }
    const {text, ...format} = decodeDocument(await input.readFile());
    return {text, format};
  } finally {
    await file?.close();
    await input.close();
  }
}

module.exports = {openDocumentFile};
