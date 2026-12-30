const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {constants} = require('node:buffer');
const {documentDecoder, decodeDocument, encodeDocument, applyDocumentChanges} = require('./files.cjs');

const minBytes = 1024 * 1024;
const maxRange = 256 * 1024; // UTF-16 code units, matching Monaco and JS strings
const chunkBytes = 128 * 1024;
const maxUnits = Math.floor(Number.MAX_SAFE_INTEGER / 2);
const outOfSpace = error => ['ENOSPC', 'EDQUOT', 'EFBIG'].includes(error.code);
const lowSurrogate = unit => unit >= 0xdc00 && unit <= 0xdfff;
const invalid = () => new RangeError('Invalid document edit or version');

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

// Promotion has to preserve even the first oversized paste on filesystems
// without anonymous handles. Use the same positional I/O on memory pages in
// that case. Never create a named plaintext copy as a fallback.
function memoryFile() {
  const pages = [];
  return {
    async writeFile(chunks) {
      let position = 0;
      for await (const bytes of chunks) {
        for (let offset = 0; offset < bytes.length;) {
          const {bytesWritten} = this.write(bytes, offset, bytes.length - offset, position);
          position += bytesWritten;
          offset += bytesWritten;
        }
      }
    },
    write(bytes, offset, length, position) {
      const index = Math.floor(position / chunkBytes);
      const page = pages[index] ||= Buffer.alloc(chunkBytes);
      const bytesWritten = bytes.copy(page, position % chunkBytes, offset, offset + length);
      return {bytesWritten};
    },
    read(bytes, offset, length, position) {
      const page = pages[Math.floor(position / chunkBytes)];
      if (!page) return {bytesRead:0};
      const start = position % chunkBytes;
      return {bytesRead:page.copy(bytes, offset, start, start + length)};
    },
    async truncate(length) { pages.length = Math.ceil(length / chunkBytes); },
    async close() { pages.length = 0; }
  };
}

// Use explicit offsets, including on retry. Partial writes beyond the last
// committed tail are unreachable until a complete edit has succeeded.
async function appendText(file, tail, text) {
  for (let start = 0; start < text.length; start += chunkBytes / 2) {
    const bytes = Buffer.from(text.slice(start, start + chunkBytes / 2), 'utf16le');
    for (let offset = 0; offset < bytes.length;) {
      const {bytesWritten} = await file.write(bytes, offset, bytes.length - offset, 2 * (tail + start) + offset);
      if (!bytesWritten) throw new Error('Unable to append document text');
      offset += bytesWritten;
    }
  }
}

// Most boundaries are unchanged. Check only new ones against the old file,
// grouping nearby offsets into bounded reads even for a fragmented edit.
async function checkBoundaries(file, positions, previous) {
  for (let i = 0; i < previous.length; i += 2) {
    positions.delete(previous[i]);
    positions.delete(previous[i] + previous[i + 1]);
  }
  const offsets = [...positions].sort((a, b) => a - b);
  for (let i = 0; i < offsets.length;) {
    const first = offsets[i];
    let end = i + 1;
    while (end < offsets.length && offsets[end] - first < chunkBytes / 2) end++;
    const bytes = Buffer.allocUnsafe(2 * (offsets[end - 1] - first + 1));
    await readExactly(file, bytes, 2 * first);
    for (; i < end; i++)
      if (lowSurrogate(bytes.readUInt16LE(2 * (offsets[i] - first)))) throw invalid();
  }
}

async function validateEdit(file, current, {version, tail, append, pieces, length}, staged = 0) {
  if (!Number.isSafeInteger(version) || version !== current.version + 1 || tail !== current.tail ||
      typeof append !== 'string' || append.includes('\r') || !append.isWellFormed() ||
      tail > maxUnits - append.length - staged || !Number.isSafeInteger(length) || length < 0 || length > maxUnits ||
      !Array.isArray(pieces) || pieces.length % 2) throw invalid();
  const next = [], offsets = new Set();
  function boundary(position) {
    if (position > tail + staged) {
      if (lowSurrogate(append.charCodeAt(position - tail))) throw invalid();
    } else if (position && position !== tail && position < tail + staged) offsets.add(position);
  }
  let total = 0;
  for (let i = 0; i < pieces.length; i += 2) {
    const start = pieces[i], count = pieces[i + 1];
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 1 ||
        count > tail + staged + append.length - start || count > length - total) throw invalid();
    boundary(start);
    boundary(start + count);
    total += count;
    // Canonicalize contiguous ranges so undoing a split restores clean state.
    if (next.length && next.at(-2) + next.at(-1) === start) next[next.length - 1] += count;
    else next.push(start, count);
  }
  if (total !== length) throw invalid();
  await checkBoundaries(file, offsets, current.pieces);
  return new DocumentSnapshot(file, version, tail + staged + append.length, length, next);
}

// A save holds only an immutable piece map. Later appends cannot alter its
// bytes, even if they arrive before the first page is encoded.
class DocumentSnapshot {
  #file;
  #ends = [];
  constructor(file, version, tail, length, pieces) {
    this.#file = file;
    this.version = version;
    this.tail = tail;
    this.length = length;
    this.pieces = Object.freeze(pieces);
    let end = 0;
    for (let i = 1; i < pieces.length; i += 2) this.#ends.push(end += pieces[i]);
    Object.freeze(this);
  }
  async read(start, length) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 ||
        length < 0 || length > maxRange || start > this.length - length)
      throw new RangeError('Invalid document range');
    if (start === this.length) return '';
    // Locate the first piece by logical UTF-16 offset, not file position.
    let lo = 0, hi = this.#ends.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.#ends[mid] <= start) lo = mid + 1;
      else hi = mid;
    }
    const size = Math.max(1, length); // a zero-width request must also begin on a boundary
    const bytes = Buffer.allocUnsafe(2 * size);
    for (let pos = start; pos < start + size; lo++) {
      const offset = pos - (this.#ends[lo - 1] || 0);
      const end = Math.min(start + size, this.#ends[lo]);
      const part = bytes.subarray(2 * (pos - start), 2 * (end - start));
      await readExactly(this.#file, part, (this.pieces[2 * lo] + offset) * 2);
      pos = end;
    }
    if (lowSurrogate(bytes.readUInt16LE(0))) throw new RangeError('Invalid document offset');
    const last = bytes.readUInt16LE(bytes.length - 2);
    if (length && last >= 0xd800 && last <= 0xdbff) length--;
    return bytes.toString('utf16le', 0, length * 2);
  }
  async *pages(start = 0, length = this.length) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) ||
        start < 0 || length < 0 || start > this.length - length) throw new RangeError('Invalid selection');
    const end = start + length;
    while (start < end) {
      const page = await this.read(start, Math.min(end - start, maxRange));
      if (!page.length) throw new RangeError('Invalid selection boundary');
      yield page;
      start += page.length;
    }
  }
  async text(start = 0, length = this.length) {
    if (length > constants.MAX_STRING_LENGTH) throw new RangeError('Selection exceeds the clipboard string limit');
    let text = '';
    for await (const page of this.pages(start, length)) text += page;
    return text;
  }
  async *encoded(format) {
    if (!this.length) yield encodeDocument('', format); // preserve a BOM after deleting everything
    const rest = {...format, bom:false};
    for await (const page of this.pages()) {
      yield encodeDocument(page, format);
      format = rest;
    }
  }
}

class DocumentSource {
  #file;
  #current;
  #saved;
  #dirty = false;
  #staged;
  constructor(file, length, id = randomUUID()) {
    this.#file = file;
    this.id = id;
    this.#current = new DocumentSnapshot(file, 0, length, length, length ? [0, length] : []);
    this.#saved = this.#current.pieces;
    Object.defineProperty(this, 'length', {enumerable:true, get:() => this.#current.length});
  }
  get version() { return this.#current.version; }
  get dirty() { return this.#dirty; }
  describe() {
    const {version, length, tail, pieces} = this.#current;
    return version ? {id:this.id, length, version, tail, pieces} : {id:this.id, length};
  }
  snapshot(version = this.version) {
    if (version !== this.version) throw invalid();
    return this.#current;
  }
  async read(start, length, version) { return this.snapshot(version).read(start, length); }
  text() { return this.#current.text(); }
  encoded(format) { return this.#current.encoded(format); }
  #updateDirty() {
    const {pieces} = this.#current;
    this.#dirty = this.#saved?.length !== pieces.length || pieces.some((part, i) => part !== this.#saved[i]);
  }
  markSaved(snapshot) {
    this.#saved = snapshot?.pieces;
    this.#updateDirty();
  }
  // Staged bytes are outside every published snapshot, including snapshots
  // held by a save in progress. Only the final edit advances the physical tail.
  async stage({sourceId, version, token, offset, text}) {
    if (sourceId !== this.id || version !== this.version || !Number.isSafeInteger(token) || token < 1 ||
        (this.#staged && this.#staged.token !== token) || offset !== (this.#staged?.length ?? 0) ||
        typeof text !== 'string' || !text || text.length > chunkBytes / 2 || text.includes('\r') ||
        !text.isWellFormed() || this.#current.tail + offset > maxUnits - text.length) throw invalid();
    this.#staged ??= {token, length:0};
    await appendText(this.#file, this.#current.tail + offset, text);
    this.#staged.length += text.length;
  }
  async abort({sourceId, token}) {
    if (sourceId !== this.id || !this.#staged || token !== this.#staged.token) return;
    this.#staged = undefined;
    await this.#file.truncate(2 * this.#current.tail);
  }
  // Called only from the document's serial mutation queue.
  async edit(message) {
    if (message.sourceId !== this.id) throw invalid();
    const {staged, stagedLength} = message;
    if (staged !== undefined || stagedLength !== undefined) {
      if (!this.#staged || !stagedLength || staged !== this.#staged.token ||
          stagedLength !== this.#staged.length || message.append !== '') throw invalid();
    } else if (this.#staged) throw invalid();
    const next = await validateEdit(this.#file, this.#current, message, stagedLength);
    await appendText(this.#file, this.#current.tail, message.append);
    this.#staged = undefined;
    this.#current = next;
    this.#updateDirty();
  }
  close() { return this.#file.close(); }
}

async function promote(text, message, directory) {
  const {sourceId, tail, version} = message;
  if (typeof sourceId !== 'string' || !sourceId.length || sourceId.length > 256 || version !== 1 ||
      tail !== text.length || text.includes('\r') || !text.isWellFormed()) throw invalid();
  async function build(file) {
    try {
      await appendText(file, 0, text);
      const source = new DocumentSource(file, text.length, sourceId);
      const original = source.snapshot();
      await source.edit(message);
      return {source, original};
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  const file = await privateFile(directory);
  if (file) {
    try { return await build(file); }
    catch (error) { if (!outOfSpace(error)) throw error; }
  }
  return build(memoryFile());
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

async function openDocumentFile(pathname, directory = os.tmpdir(), pagedFallback = false) {
  const input = await fs.open(pathname, 'r');
  let file;
  try {
    const info = await input.stat();
    if (info.isFile() && info.size >= minBytes) {
      file = await privateFile(directory);
      if (!file && pagedFallback) file = memoryFile();
    }
    if (file) {
      try {
        const result = await buildSnapshot(input, info, file);
        file = null; // ownership transferred to the document
        return result;
      } catch (error) {
        // A full temporary volume must not prevent opening an otherwise valid
        // document. Positional reads have left the input cursor at byte zero.
        if (!outOfSpace(error)) throw error;
        await file.close();
        file = null;
        if (pagedFallback) {
          file = memoryFile();
          const result = await buildSnapshot(input, info, file);
          file = null;
          return result;
        }
      }
    }
    const {text, ...format} = decodeDocument(await input.readFile());
    return {text, format};
  } finally {
    await file?.close();
    await input.close();
  }
}

// Renderer edits, content acknowledgements and source reads share one ordered
// lane per document. A read or save takes a snapshot inside the lane and then
// releases it before doing I/O, so a long operation never blocks more edits.
class DocumentSession {
  #pending = Promise.resolve();
  #failure;
  revision = 0;
  constructor(data) { this.replace(data); }
  replace({source, text, format, recovered = false, deferred}) {
    this.deferred = deferred;
    this.source = source;
    this.text = this.savedText = text;
    this.format = format;
    // An unsaved restore must stay dirty until an explicit save or reload.
    if (recovered) {
      if (source) source.markSaved(null);
      else this.savedText = undefined;
    }
    this.needsResync = this.promoting = false;
    this.#failure = null;
    this.revision++;
  }
  get rejectedEdit() { return this.#failure; }
  get dirty() {
    if (this.deferred) return this.deferred.dirty;
    return !!this.#failure || this.needsResync || (this.source ? this.source.dirty : this.text !== this.savedText);
  }
  get content() { return this.source ? {source:this.source.describe()} : {text:this.text}; }
  #enqueue(operation) {
    const result = this.#pending.then(operation);
    this.#pending = result.then(() => {}, () => {});
    return result;
  }
  settled() { return this.#pending; }
  sourceSnapshot(sourceId, version) {
    return this.#enqueue(() => {
      if (!this.source || this.source.id !== sourceId) throw invalid();
      return this.source.snapshot(version);
    });
  }
  stageSource(message) {
    return this.#enqueue(() => {
      if (this.#failure || !this.source) throw this.#failure || invalid();
      return this.source.stage(message);
    });
  }
  abortSource(message) {
    return this.#enqueue(() => this.source?.abort(message));
  }
  editSource(message, directory = os.tmpdir()) {
    this.revision++;
    if (!this.source && message.promote === true) this.promoting = true;
    return this.#enqueue(async () => {
      try {
        if (message.promote === true) {
          if (this.source || this.needsResync) throw invalid();
          const {source, original} = await promote(this.text, message, directory);
          // A memory-mode save may finish either before or after promotion.
          if (this.text !== this.savedText) source.markSaved(null);
          if (this.saving?.snapshot?.text === this.text) this.saving.snapshot.original = original;
          this.source = source;
          this.text = this.savedText = undefined;
          this.promoting = false;
        } else {
          if (!this.source || (message.promote !== undefined && message.promote !== false)) throw invalid();
          await this.source.edit(message);
        }
        this.#failure = null;
      } catch (error) {
        // Fail closed. The renderer can resend this version and its successors.
        this.#failure = error;
        throw error;
      }
    });
  }
  changed(message) {
    this.revision++;
    return this.#enqueue(() => {
      if (this.source || this.#failure) return;
      const full = typeof message.text === 'string';
      if (!full && this.needsResync) return;
      const text = full ? message.text : applyDocumentChanges(this.text, message);
      this.needsResync = text === null;
      if (this.needsResync) return false;
      this.text = text === this.savedText ? this.savedText : text;
      return true;
    });
  }
  capture(message) {
    const revision = this.revision;
    return this.#enqueue(() => {
      if (this.#failure) throw this.#failure;
      if (this.source) {
        if (message.sourceId !== this.source.id || message.version !== this.source.version) throw invalid();
        return {id:this.source.id, state:this.source.snapshot(), revision};
      }
      if (typeof message.text !== 'string') throw invalid();
      this.needsResync = false;
      this.text = message.text === this.savedText ? this.savedText : message.text;
      return {text:this.text, revision};
    });
  }
  saved(snapshot) {
    if (this.source) this.source.markSaved(snapshot.state || snapshot.original);
    else this.savedText = snapshot.text;
  }
}

module.exports = {openDocumentFile, DocumentSession};
