const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {atomicSave, encodeDocument, fileHash} = require('./files.cjs');
const {openDocumentFile} = require('./document-cache.cjs');

// This version describes the storage format, not the application's version.
// A tab's original encoding and on-disk hash remain separate from its recovery
// copy. Always prefix the latter with a BOM, including for text starting U+FEFF.
const recoveryFormat = {encoding:'utf8', bom:true, newline:'\n'};
const layouts = new Set(['preview','vertical','horizontal','editor']);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validName = name => typeof name === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.md$/.test(name);
const identity = info => [info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join('/');
const maxManifestSize = 16 * 1024 * 1024;

function validTab(tab) {
  if (!tab || typeof tab.dirty !== 'boolean' || !layouts.has(tab.layout)) return false;
  const {file, format, body} = tab;
  if (file !== undefined && (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))) return false;
  if (!format || !['utf8','utf16le','utf16be'].includes(format.encoding) || typeof format.bom !== 'boolean' ||
      !['\n','\r','\r\n'].includes(format.newline) || !(file ? isHash(format.hash) : format.hash === null)) return false;
  return body ? validName(body.name) && isHash(body.hash) && typeof body.identity === 'string' : !tab.dirty;
}

function validWindow(win) {
  return Array.isArray(win?.tabs) && win.tabs.every(validTab) && Number.isInteger(win.selected) &&
    win.selected >= 0 && win.selected < win.tabs.length;
}

async function* encodedText(text) {
  if (!text.isWellFormed()) throw new Error('Invalid draft text');
  let end = 0;
  do {
    const start = end;
    end = Math.min(start + 65536, text.length);
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    yield encodeDocument(text.slice(start,end), {...recoveryFormat, bom:start === 0});
  } while (end < text.length);
}

async function regularFile(file) {
  const info = await fs.lstat(file);
  if (!info.isFile()) throw new Error('Not a regular file');
  return info;
}

function capture(doc) {
  if (doc.deferred) return {tab:doc.deferred};
  if (doc.rejectedEdit || doc.needsResync) throw doc.rejectedEdit || new Error('Document out of sync');
  const tab = {file:doc.file, format:{...doc.format}, layout:doc.layout, dirty:doc.dirty};
  const value = doc.source ? doc.source.snapshot() : doc.text;
  return {doc, tab, value};
}

class UnavailableWorkspaceDraft extends Error {
  constructor(file, position) {
    super('Missing or damaged recovery file');
    this.file = file;
    this.position = position;
  }
}

class WorkspaceStore {
  #hash = null;
  #bodies = new Map();
  #preserve = new Set();
  #cache = new WeakMap();

  constructor(directory) {
    this.manifest = path.join(directory, 'workspace-v1.json');
    this.directory = path.join(directory, 'workspace-v1.documents');
  }

  async read() {
    let info;
    try { info = await regularFile(this.manifest); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    try {
      if (info.size > maxManifestSize) throw new Error('Session manifest too large');
      const bytes = await fs.readFile(this.manifest);
      const data = JSON.parse(bytes);
      if (data?.version !== 1 || !Array.isArray(data.windows) || !data.windows.every(validWindow))
        throw new Error('Invalid session manifest');
      this.#hash = createHash('sha256').update(bytes).digest('hex');
      for (const win of data.windows)
        for (const {body} of win.tabs) if (body) this.#bodies.set(body.name,body);
      return data.windows;
    } catch (error) {
      // Preserve an unreadable manifest and all of its documents for recovery.
      // Never move a concurrent external replacement aside.
      if (identity(await regularFile(this.manifest)) === identity(info))
        await fs.rename(this.manifest, this.manifest + '.' + randomUUID() + '.bak');
      throw error;
    }
  }

  async #bodyPath(name) {
    if (!validName(name) || !(await fs.lstat(this.directory)).isDirectory())
      throw new Error('Invalid recovery path');
    return path.join(this.directory, name);
  }

  async #matchingPath(body) {
    try {
      const file = await this.#bodyPath(body.name);
      if (identity(await regularFile(file)) === body.identity) return file;
    } catch { /* Missing or externally replaced. */ }
  }

  async #remove(body) {
    // Never recursively delete a directory or remove a substituted recovery file.
    if (this.#preserve.has(body.name)) return;
    const file = await this.#matchingPath(body);
    if (file) await fs.unlink(file);
  }

  async #validDraft(body) {
    if (await this.#matchingPath(body)) return true;
    // A copied profile can have different file identities. Only rehash
    // these exceptional cases, without constructing an editor or cache.
    try {
      const file = await this.#bodyPath(body.name);
      const before = identity(await regularFile(file));
      return await fileHash(file) === body.hash && before === identity(await regularFile(file));
    } catch { return false; }
  }

  async #write(value) {
    await fs.mkdir(this.directory, {recursive:true, mode:0o700});
    const name = randomUUID() + '.md';
    const file = await this.#bodyPath(name);
    const data = typeof value === 'string' ? encodedText(value) : value.encoded(recoveryFormat);
    const hash = await atomicSave(file, data, null);
    return {name, hash, identity:identity(await regularFile(file))};
  }

  // Metadata for background tabs is enough to build the tab strip. Do not
  // open their caches, read all their files or launch hidden renderers yet.
  async restore(doc) {
    const {file, body, dirty, format} = doc.deferred;
    let data, warning, reuse = false;
    const fromFile = async () => {
      if (!file || !(await fs.stat(file)).isFile()) throw new Error('Missing original');
      return openDocumentFile(file, undefined, true);
    };
    if (!dirty) {
      if (!file) data = {text:'', format:{...format}};
      else {
        try { data = await fromFile(); } catch (error) { if (!body) throw error; }
        reuse = data && body && data.format.hash === format.hash && await this.#matchingPath(body);
      }
    }
    if (!data) {
      try {
        const recovery = await this.#bodyPath(body.name);
        await regularFile(recovery);
        data = await openDocumentFile(recovery, undefined, true);
        if (data.format.hash !== body.hash) {
          await data.source?.close();
          throw new Error('Recovery copy changed');
        }
        data.format = {...format};
        data.recovered = true;
        reuse = true;
        if (file) {
          const current = await fileHash(file).catch(() => null);
          if (current === null || !dirty) warning = 'workspaceRecovered';
          else if (current !== format.hash) warning = 'workspaceConflict';
        }
      } catch (error) {
        // Do not delete a damaged draft when a readable original is available.
        // If the volume has just gone away, keep this tab and its reference
        // so a later Retry can still recover edits to a named file.
        if (error.code) throw error;
        await regularFile(await this.#bodyPath(body.name));
        this.#preserve.add(body.name);
        warning = 'workspaceDraftFailed';
        data = await fromFile();
      }
    }
    doc.replace(data);
    if (reuse) this.#cache.set(doc, {value:doc.source ? doc.source.snapshot() : doc.text, body});
    return warning;
  }

  // Calls are serialized by the host. Pin immutable page maps before the
  // first await, so edits during the write go to the next checkpoint.
  async save(windows) {
    const captured = windows.map(({bounds, selected, tabs}) => ({bounds, selected, tabs:tabs.map(capture)}));
    const created = [], current = new Map();
    try {
      for (const win of captured) for (const [index, {doc, tab, value}] of win.tabs.entries()) {
        if (!doc && tab.dirty && !await this.#validDraft(tab.body))
          throw new UnavailableWorkspaceDraft(tab.file, index + 1);
        if (doc && (tab.file || tab.dirty)) {
          const previous = this.#cache.get(doc);
          if (previous?.value === value && await this.#matchingPath(previous.body)) tab.body = previous.body;
          else {
            try {
              tab.body = await this.#write(value);
              created.push(tab.body);
            } catch (error) {
              // A clean, verifiably intact original can be reopened without
              // its secondary copy if the recovery volume is out of space.
              if (tab.dirty || !tab.file || await fileHash(tab.file) !== tab.format.hash) throw error;
            }
          }
        }
        if (tab.body) current.set(tab.body.name, tab.body);
      }
      const manifest = {version:1, windows:captured.map(({bounds, selected, tabs}) =>
        ({bounds, selected, tabs:tabs.map(({tab})=>tab)}))};
      if (!manifest.windows.every(validWindow)) throw new Error('Invalid session manifest');
      const bytes = Buffer.from(JSON.stringify(manifest));
      if (bytes.length > maxManifestSize) throw new Error('Session manifest too large');
      this.#hash = await atomicSave(this.manifest, bytes, this.#hash);
    } catch (error) {
      for (const body of created) await this.#remove(body).catch(() => {});
      throw error;
    }
    for (const win of captured) for (const {doc, tab, value} of win.tabs) {
      if (!doc) continue;
      if (tab.body) this.#cache.set(doc, {value,body:tab.body});
      else this.#cache.delete(doc);
    }
    for (const [name, body] of this.#bodies)
      if (!current.has(name)) await this.#remove(body).catch(() => {});
    this.#bodies = current;
  }
}

module.exports = {WorkspaceStore, UnavailableWorkspaceDraft, layouts};
