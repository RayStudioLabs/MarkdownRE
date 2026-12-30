const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
// The first buffer includes the complete BOM (or the entire file if shorter).
// Normal opens and the paged reader share exactly the same validation rules.
function documentDecoder(header) {
  let encoding = 'utf8', skip = 0;
  if (header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf) skip = 3;
  else if (header[0] === 0xff && header[1] === 0xfe) { encoding = 'utf16le'; skip = 2; }
  else if (header[0] === 0xfe && header[1] === 0xff) { encoding = 'utf16be'; skip = 2; }
  const bom = skip > 0;
  const decoder = new TextDecoder(encoding === 'utf8' ? 'utf-8' : encoding === 'utf16le' ? 'utf-16le' : 'utf-16be',
    {fatal:true, ignoreBOM:true});
  let pendingCR = false, newline;
  function decode(bytes, stream = false) {
    let text;
    try { text = decoder.decode(bytes.subarray(skip), {stream}); }
    catch { throw new Error('无法识别文件编码，文件未打开。支持 UTF-8 和带 BOM 的 UTF-16。'); }
    skip = 0;
    if (pendingCR) text = '\r' + text;
    pendingCR = stream && text.endsWith('\r');
    if (pendingCR) text = text.slice(0, -1);
    const cr = text.includes('\r'), lf = text.includes('\n');
    if (!cr && !lf) return text;
    const eol = cr ? (lf ? '\r\n' : '\r') : '\n';
    if ((newline && newline !== eol) || (cr && lf && /\r(?!\n)|(?<!\r)\n/.test(text)))
      throw new Error('文件包含混合换行符，暂无法安全编辑。');
    newline = eol;
    return cr ? text.replaceAll(eol, '\n') : text;
  }
  return {decode, format:() => ({encoding, bom, newline:newline || '\n'})};
}
function decodeDocument(data) {
  const decoder = documentDecoder(data);
  const text = decoder.decode(data);
  return {text, ...decoder.format(), hash:digest(data)};
}
function encodeDocument(text, format) {
  if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
  if (format.newline !== '\n') text = text.replaceAll('\n', format.newline);
  let data=Buffer.from(text,format.encoding==='utf8'?'utf8':'utf16le');
  if (format.encoding==='utf16be') data.swap16();
  if (format.bom) data=Buffer.concat([Buffer.from(format.encoding==='utf8'?[239,187,191]:format.encoding==='utf16le'?[255,254]:[254,255]),data]);
  return data;
}
// Monaco edits refer to UTF-16 offsets in the original document, highest
// first. Invalid or incomplete batches must never be applied partially.
function applyDocumentChanges(source, {beforeLength, length, changes}) {
  if (beforeLength !== source.length || !Number.isSafeInteger(length) || length < 0 ||
      !Array.isArray(changes) || !changes.length) return null;
  const splitsPair = offset => {
    const unit = source.charCodeAt(offset);
    return unit >= 0xdc00 && unit <= 0xdfff;
  };
  let cursor = beforeLength, expected = beforeLength;
  const parts = [];
  for (const change of changes) {
    const {rangeOffset:start, rangeLength:count, text} = change ?? {};
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) ||
        count < 0 || count > cursor - start || typeof text !== 'string' ||
        text.includes('\r') || !text.isWellFormed() || splitsPair(start) || splitsPair(start + count)) return null;
    parts.push(source.slice(start + count, cursor), text);
    cursor = start;
    expected += text.length - count;
  }
  if (expected !== length) return null;
  const prefix = source.slice(0, cursor);
  if (changes.length === 1) return prefix + parts[1] + parts[0];
  parts.push(prefix);
  return parts.reverse().join('');
}

// Saving checks the on-disk version more than once. Keep each read bounded.
async function fileHash(file) {
  let handle;
  try {
    // A saved path may now point at a FIFO or device. Opening either during
    // session restore or an overwrite check can hang the app indefinitely.
    if (!(await fs.stat(file)).isFile()) throw new Error('Not a regular file');
    handle = await fs.open(file, 'r');
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const {bytesRead} = await handle.read(chunk);
      if (!bytesRead) return hash.digest('hex');
      hash.update(chunk.subarray(0, bytesRead));
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close();
  }
}
async function atomicSave(file, data, expectedHash) {
  if (await fileHash(file)!==expectedHash) throw new Error('文件在保存前再次发生变化，请重试。');
  const temp=path.join(path.dirname(file),`.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
  let handle;
  const hash = crypto.createHash('sha256');
  // Accept a byte buffer or a stream of encoded snapshot pages. Compute the
  // new version while writing rather than opening or assembling it again.
  async function* bytes() {
    const chunks = data[Symbol.asyncIterator] ? data : [data];
    for await (const chunk of chunks) {
      hash.update(chunk);
      yield chunk;
    }
  }
  try {
    const mode=await fs.stat(file).then(s=>s.mode).catch(()=>0o600);
    handle=await fs.open(temp,'wx',mode);await handle.writeFile(bytes());await handle.sync();await handle.close();handle=null;
    if(await fileHash(file)!==expectedHash)throw new Error('文件已被其他程序修改，未覆盖外部内容。');
    await fs.rename(temp,file);
  } finally {if(handle)await handle.close();await fs.rm(temp,{force:true}).catch(()=>{});}
  return hash.digest('hex');
}
async function confinedPath(root, relative) {
  if (!relative || relative.includes('\\') || relative.includes('\0') || path.isAbsolute(relative) || relative.split('/').includes('..')) throw new Error('非法资源路径');
  const base=await fs.realpath(root), resolved=await fs.realpath(path.resolve(base,relative));
  const rel=path.relative(base,resolved);
  if(rel.startsWith('..'+path.sep)||rel==='..'||path.isAbsolute(rel))throw new Error('资源超出文档目录');
  return resolved;
}
module.exports={documentDecoder,decodeDocument,encodeDocument,applyDocumentChanges,fileHash,atomicSave,confinedPath};
