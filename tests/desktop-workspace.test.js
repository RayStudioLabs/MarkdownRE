import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const {WorkspaceStore} = require('../desktop/workspace.cjs');
const {openDocumentFile, DocumentSession} = require('../desktop/document-cache.cjs');
const {encodeDocument, fileHash} = require('../desktop/files.cjs');

const utf8 = {encoding:'utf8',bom:false,newline:'\n',hash:null};
const utf16 = {encoding:'utf16be',bom:true,newline:'\r\n'};
const bounds = {x:31,y:82,width:601,height:470};
const group = (...tabs) => ({bounds, selected:tabs.length-1, tabs});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'markdownre-workspace-'));
  const file = path.join(dir,'文档 100%.md');
  const store = new WorkspaceStore(dir);
  const opened = [];
  t.after(async () => {
    for (const doc of opened) await doc.source?.close();
    await fs.rm(dir, {recursive:true,force:true});
  });
  function session(data = {text:'',format:{...utf8}}, file, layout = 'preview') {
    const doc = Object.assign(new DocumentSession(data),{file,layout});
    opened.push(doc);
    return doc;
  }
  const deferred = tab => session({deferred:tab},tab.file,tab.layout);
  const manifest = async () => JSON.parse(await fs.readFile(store.manifest,'utf8'));
  const recovery = tab => path.join(store.directory,tab.body.name);
  const bodies = async () => (await fs.readdir(store.directory)).sort();
  assert.deepEqual(await store.read(), []);
  return {dir, file, store, session, deferred, manifest, recovery, bodies};
}

test('restart keeps window/tab order, blank tabs and unsaved edits without altering originals', async t => {
  const {dir, file, store, session, deferred, manifest, bodies} = await fixture(t);
  await fs.writeFile(file, encodeDocument('original\n', utf16));
  const pristine = session(await openDocumentFile(file),file,'horizontal');
  const draft = session(), blank = session();
  const text = '\ufeff' + 'a'.repeat(65534) + '🌿\nEND';
  await draft.changed({text});
  const windows = [group(pristine), group(blank,draft)];
  await store.save(windows);
  const first = await manifest();
  assert.equal(first.version,1);
  assert.ok(JSON.stringify(first).length < 2000);
  assert.deepEqual(first.windows.map(win=>win.selected), [0,1]);
  assert.deepEqual(first.windows[0].bounds,bounds);
  assert.equal(first.windows[0].tabs[0].layout,'horizontal');
  assert.equal(first.windows[1].tabs[0].body,undefined);
  const previous = await bodies();
  assert.equal(previous.length,2);
  await store.save(windows);
  assert.deepEqual(await bodies(),previous);
  const next = new WorkspaceStore(dir);
  const [[clean],[empty,restored]] = (await next.read()).map(win => win.tabs.map(deferred));
  await next.restore(restored);
  assert.equal(restored.text,text);
  assert.ok(restored.dirty);
  await next.save([group(clean),group(empty,restored)]);
  assert.equal(clean.text,undefined);
  assert.deepEqual(await bodies(),previous);
  await next.restore(empty);
  assert.equal(empty.text,'');
  assert.equal(empty.dirty,false);
  await fs.writeFile(file,'new content');
  await next.restore(clean);
  assert.equal(clean.text,'new content');
  assert.equal(clean.dirty,false);
  await next.save([group(clean)]);
  assert.equal((await bodies()).length,1);
  assert.equal(await fs.readFile(file,'utf8'),'new content');
  await next.save([]);
  assert.deepEqual(await bodies(),[]);
  assert.deepEqual((await manifest()).windows,[]);
});

test('restores deleted originals and dirty conflicts with the original encoding and save guard',async t => {
  const {dir,file,store,session,deferred,manifest,recovery} = await fixture(t);
  const original = 'original\n第一行\n';
  await fs.writeFile(file,encodeDocument(original,utf16));
  const doc = session(await openDocumentFile(file),file);
  const hash = await fileHash(file);
  await store.save([group(doc)]);
  await fs.unlink(file);
  let next = new WorkspaceStore(dir);
  const recovered = deferred((await next.read())[0].tabs[0]);
  assert.equal(await next.restore(recovered),'workspaceRecovered');
  assert.equal(recovered.text,original);
  assert.ok(recovered.dirty);
  assert.deepEqual(recovered.format,{...utf16,hash});
  await recovered.changed({text:''});
  await next.save([group(recovered)]);
  assert.ok((await fs.stat(recovery((await manifest()).windows[0].tabs[0]))).size > 0);
  await fs.writeFile(file,'externally modified');
  next = new WorkspaceStore(dir);
  const dirty = deferred((await next.read())[0].tabs[0]);
  assert.equal(await next.restore(dirty),'workspaceConflict');
  assert.ok(dirty.dirty);
  assert.equal(dirty.text,'');
  assert.deepEqual(dirty.format,{...utf16,hash});
  assert.notEqual(await fileHash(file),dirty.format.hash);
  assert.equal(await fs.readFile(file,'utf8'),'externally modified');
  dirty.saved(await dirty.capture({text:''}));
  assert.equal(dirty.dirty,false);
});

test('a streamed checkpoint pins the page map and permits concurrent disk edits', async t => {
  const {dir, file, store, session, deferred} = await fixture(t);
  const text = 'x'.repeat(262143) + '🎉' + '草稿😀\n'.repeat(140000);
  await fs.writeFile(file,encodeDocument(text,utf16));
  // A volume without anonymous handles still decodes into bounded pages.
  const pending = await openDocumentFile(file,path.join(dir,'unavailable'),true);
  const doc = session(pending,file,'editor');
  assert.ok(doc.source && !doc.text);
  const append = async suffix => {
    const before = doc.source.snapshot();
    await doc.editSource({sourceId:doc.source.id, version:before.version+1, tail:before.tail,
      append:suffix, pieces:[0,before.tail+suffix.length], length:before.tail+suffix.length});
  };
  await append('①');
  const saving = store.save([group(doc)]);
  await append('②');
  await saving;
  const next = new WorkspaceStore(dir);
  const copy = deferred((await next.read())[0].tabs[0]);
  await next.restore(copy);
  assert.ok(copy.source && copy.dirty && !copy.text);
  assert.equal(await copy.source.text(),text+'①');
  assert.equal(await doc.source.read(text.length,2),'①②');
  await next.save([group(doc)]);
  const again = new WorkspaceStore(dir);
  const latest = deferred((await again.read())[0].tabs[0]);
  await again.restore(latest);
  assert.equal(await latest.source.text(),text+'①②');
  assert.equal(latest.layout,'editor');
});

test('failed manifest publication rolls back new recovery files and keeps the last good session', async t => {
  const {store, session, bodies} = await fixture(t);
  const draft = session();
  await draft.changed({text:'first'});
  await store.save([group(draft)]);
  const files = await bodies();
  const original = await fs.readFile(store.manifest);
  await draft.changed({text:'second'});
  for (let i = 0; i < 3; i++) {
    const rename = fs.rename;
    fs.rename = async (from,to) => {
      if (to === store.manifest) throw new Error('Simulated volume failure');
      return rename(from,to);
    };
    try { await assert.rejects(store.save([group(draft)]),/Simulated volume failure/); }
    finally { fs.rename = rename; }
    assert.deepEqual(await bodies(),files);
    assert.deepEqual(await fs.readFile(store.manifest),original);
  }
  await store.save([group(draft)]);
  assert.equal((await bodies()).length,1);
  assert.notDeepEqual(await bodies(),files);
});

test('an offline named draft can be retried without opening the original in its place', async t => {
  const {dir,file,store,session,deferred,recovery} = await fixture(t);
  await fs.writeFile(file,'original');
  const doc = session(await openDocumentFile(file),file);
  await doc.changed({text:'unsaved'});
  await store.save([group(doc)]);
  const next = new WorkspaceStore(dir);
  const [saved] = await next.read();
  const restored = deferred(saved.tabs[0]);
  const copy = recovery(saved.tabs[0]);
  await fs.rename(copy,copy+'.offline');
  await assert.rejects(next.restore(restored), {code:'ENOENT'});
  assert.equal(restored.deferred,saved.tabs[0]);
  assert.equal(restored.text,undefined);
  await fs.rename(copy+'.offline',copy);
  await next.restore(restored);
  assert.equal(restored.text,'unsaved');
  assert.ok(restored.dirty);
  assert.equal(await fs.readFile(file,'utf8'),'original');
});

test('damaged and substituted recovery files are neither opened nor removed as owned copies',async t => {
  const {dir,file,store,session,manifest,deferred,recovery} = await fixture(t);
  await fs.writeFile(file,'original');
  const doc = session(await openDocumentFile(file),file);
  await doc.changed({text:'draft'});
  await store.save([group(doc)]);
  const stale = recovery((await manifest()).windows[0].tabs[0]);
  await fs.writeFile(stale,'externally replaced');
  const next = new WorkspaceStore(dir);
  const copy = deferred((await next.read())[0].tabs[0]);
  assert.equal(await next.restore(copy),'workspaceDraftFailed');
  assert.equal(copy.text,'original');
  await next.save([group(copy)]);
  assert.equal(await fs.readFile(stale,'utf8'),'externally replaced');
  const before = recovery((await manifest()).windows[0].tabs[0]);
  await fs.unlink(before);
  await fs.mkdir(before);
  const keep = path.join(before,'keep.txt');
  await fs.writeFile(keep,'unrelated');
  await next.save([]);
  assert.equal(await fs.readFile(keep,'utf8'),'unrelated');
});

test('only intact clean originals may be checkpointed without a secondary copy', async t => {
  const {store,file,session,manifest} = await fixture(t);
  await fs.writeFile(file,'first');
  const doc = session(await openDocumentFile(file),file);
  await fs.writeFile(store.directory,'recovery directory unavailable');
  await store.save([group(doc)]);
  const first = await manifest();
  assert.equal(first.windows[0].tabs[0].body,undefined);
  await fs.writeFile(file,'changed');
  await assert.rejects(store.save([group(doc)]));
  await fs.writeFile(file,'first');
  await doc.changed({text:'second'});
  await assert.rejects(store.save([group(doc)]));
  assert.deepEqual(await manifest(),first);
  assert.equal(await fs.readFile(file,'utf8'),'first');
});

test('a replaced non-regular original never discards the draft or becomes a save target', async t => {
  const {dir,store,file,session,deferred} = await fixture(t);
  await fs.writeFile(file,'first');
  const doc = session(await openDocumentFile(file),file);
  await doc.changed({text:'second'});
  await store.save([group(doc)]);
  await fs.unlink(file);
  await fs.mkdir(file);
  const next = new WorkspaceStore(dir);
  const draft = deferred((await next.read())[0].tabs[0]);
  assert.equal(await next.restore(draft),'workspaceRecovered');
  assert.equal(draft.text,'second');
  assert.equal(draft.dirty,true);
  await assert.rejects(fileHash(file),/regular file/);
  assert.deepEqual(await fs.readdir(file),[]);
});

test('an unreadable manifest is preserved and cannot name arbitrary recovery paths', async t => {
  const {dir,file,store,session,manifest} = await fixture(t);
  const doc = session();
  await doc.changed({text:'draft'});
  await store.save([group(doc)]);
  const invalid = await manifest();
  invalid.windows[0].tabs[0].body.name='../'+path.basename(file);
  await fs.writeFile(file,'unrelated');
  const bytes = JSON.stringify(invalid);
  await fs.writeFile(store.manifest,bytes);
  const next = new WorkspaceStore(dir);
  await assert.rejects(next.read(),/Invalid session/);
  await next.save([]);
  const backup = (await fs.readdir(dir)).find(name=>name.endsWith('.bak'));
  assert.equal(await fs.readFile(path.join(dir,backup),'utf8'),bytes);
  assert.equal(await fs.readFile(file,'utf8'),'unrelated');
});

test('an unavailable lazy draft prevents publication until its original bytes return',async t=>{
  const {dir, store, session, deferred, recovery} = await fixture(t);
  const draft = session();
  await draft.changed({text:'inactive'});
  await store.save([group(draft,session())]);
  const writer = new WorkspaceStore(dir);
  const [saved] = await writer.read();
  const tabs = saved.tabs.map(deferred);
  await writer.restore(tabs[1]);
  const copy = recovery(saved.tabs[0]);
  const previous = await fs.readFile(writer.manifest);
  const contents = await fs.readFile(copy);
  await fs.unlink(copy);
  const save = () => writer.save([group(...tabs)]);
  await assert.rejects(save(), error=>error.position===1);
  assert.deepEqual(await fs.readFile(writer.manifest),previous);
  const corrupt = Buffer.from(contents);
  corrupt[corrupt.length-1] ^= 1;
  await fs.writeFile(copy,corrupt);
  await assert.rejects(save(),error=>error.position===1);
  assert.deepEqual(await fs.readFile(writer.manifest),previous);
  await fs.writeFile(copy,contents);
  await save();
  assert.ok(tabs[0].deferred);
  assert.equal(tabs[0].text,undefined);
  await writer.restore(tabs[0]);
  assert.equal(tabs[0].text,'inactive');
});
