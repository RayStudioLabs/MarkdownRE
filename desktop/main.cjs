const {app,BrowserWindow,BaseWindow,WebContentsView,Menu,dialog,ipcMain,protocol,shell,clipboard} = require('electron');
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {fileURLToPath}=require('node:url');
const {encodeDocument,fileHash,atomicSave,confinedPath}=require('./files.cjs');
const {openDocumentFile,DocumentSession}=require('./document-cache.cjs');
const {openDefaultAppSettings}=require('./windows/default-app.cjs');
const UI='markdownre://ui/index.html';
const START_PAGE=UI+'?start';
const dictionaries=require('../web-dist/locales.json');
const languageNames={'zh-Hans':'简体中文','zh-Hant':'繁體中文',en:'English',de:'Deutsch',fr:'Français',es:'Español',ja:'日本語',ko:'한국어','pt-BR':'Português (Brasil)',it:'Italiano'};
function resolveLanguage(value) {if (value && value !== 'system' && languageNames[value]) return value; const tag=app.getLocale().replaceAll('_','-').toLowerCase();if(tag==='zh'||tag.startsWith('zh-')){const parts=tag.split('-');return parts.includes('hant')?'zh-Hant':parts.includes('hans')?'zh-Hans':parts.some(part=>['tw','hk','mo'].includes(part))?'zh-Hant':'zh-Hans';}if(tag.startsWith('pt'))return 'pt-BR';return languageNames[tag.split('-')[0]]?tag.split('-')[0]:'en';}
function t(key){return dictionaries[resolveLanguage(preferences.language)]?.[key]||dictionaries.en[key]||key;}

const webRoot=path.join(__dirname,'../web-dist');
const documents=new Map();
let startPage;
const tabs=require('./tabs.cjs').createTabManager({
  send, name:doc=>doc.file?path.basename(doc.file):`${t('untitled')}.md`,
  confirmClose, updateChecks:updateWindowChecks,
  dispose(doc) {
    documents.delete(doc.id);
    void doc.settled().then(() => closeSource(doc.source));
    if(!doc.view.webContents.isDestroyed())doc.view.webContents.close();
    makeMenu();
  }
});
const themes=new Set(['dark-background','light-background','smoooooth','solarized-dark','solarized-light','tango-dark','tango-light']);
let preferences={theme:'solarized-light',horizontal:0.5,vertical:0.5,language:'system'},preferencesQueue=Promise.resolve();
const earlyFiles=[];
protocol.registerSchemesAsPrivileged([{scheme:'markdownre',privileges:{standard:true,secure:true,supportFetchAPI:true,allowServiceWorkers:false}}]);
if(!app.requestSingleInstanceLock()) {app.quit();} else {
  const startup=app.whenReady().then(start).catch(error=>{dialog.showErrorBox(t('startupFailed'),localizedError(error));app.quit();});
  app.on('second-instance',async (_event,args)=>{
    await startup;
    const files=documentArgs(args);
    if(files.length)for(const file of files)await openDocument(file);
    else tabs.last()?.focus();
  });
  app.on('open-file',(event,file)=>{event.preventDefault();if(app.isReady())void startup.then(()=>openDocument(file));else earlyFiles.push(file);});
}
// Electron's synchronous quit cannot wait for a renderer barrier or a disk
// save. Close one document at a time and stop at the first cancellation.
let quitting = false;
app.on('before-quit', event => {
  if (!documents.size) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void (async () => {
    try {
      for (const doc of [...documents.values()]) {
        if (!documents.has(doc.id)) continue;
        await tabs.close(doc);
        if (documents.has(doc.id)) return;
      }
      if (!documents.size) app.quit();
    } finally { quitting = false; }
  })();
});
app.on('window-all-closed',()=>{if (!quitting) app.quit();});
function documentArgs(args) {return args.slice(app.isPackaged?1:2).filter(arg=>!arg.startsWith('-')&&/\.(md|markdown|mdown|txt)$/i.test(arg)).map(file=>file.startsWith('file:')?fileURLToPath(file):path.resolve(file));}
function send(doc,message){if(!doc.win.isDestroyed()&&!doc.view.webContents.isDestroyed())doc.view.webContents.send('native-message',message);}
function updateTitle(doc){doc.lastDirty = doc.dirty; tabs.refresh(doc.win);}
function closeSource(source) { if (source) void source.close().catch(() => {}); }

async function readSource(doc, {sourceId, request, start, length, version}) {
  if (typeof sourceId !== 'string' || !Number.isSafeInteger(request)) return;
  const reply = {type:'sourceRange', sourceId, request};
  try {
    const snapshot = await doc.sourceSnapshot(sourceId, version);
    const text = await snapshot.read(start, length);
    if (doc.source?.id !== sourceId || (version !== undefined && version !== doc.source.version))
      throw new Error(t('renderFailed'));
    reply.text = text;
  } catch (error) { reply.error = localizedError(error); }
  if (documents.has(doc.id)) send(doc, reply);
}

async function copySource(doc, {sourceId, request, start, length, version}) {
  if (typeof sourceId !== 'string' || !Number.isSafeInteger(request)) return;
  const reply = {type:'sourceCopied', sourceId, request};
  try {
    if (!Number.isSafeInteger(version) || !Number.isSafeInteger(length) || length < 1 ||
        !Number.isSafeInteger(start) || doc.win.active !== doc) throw new Error(t('renderFailed'));
    const snapshot = await doc.sourceSnapshot(sourceId, version);
    const text = await snapshot.text(start, length);
    if (!documents.has(doc.id) || doc.win.active !== doc || doc.source?.id !== sourceId ||
        doc.source.version !== version) throw new Error(t('renderFailed'));
    await clipboard.writeText(text);
  } catch (error) { reply.error = localizedError(error); }
  if (documents.has(doc.id)) send(doc, reply);
}

async function stageSource(doc, message) {
  const {sourceId, request} = message;
  if (typeof sourceId !== 'string' || !Number.isSafeInteger(request)) return;
  const reply = {type:'sourceStaged', sourceId, request};
  try {
    await doc.stageSource(message);
    // A large paste can outlast the save timeout while still making progress.
    for (const pending of doc.requests.values()) pending.timer.refresh();
  } catch (error) { reply.error = localizedError(error); }
  if (documents.has(doc.id)) send(doc, reply);
}

async function editSource(doc, message) {
  const {sourceId, version} = message;
  const reply = {type:'sourceEdited', sourceId, version};
  try { await doc.editSource(message); }
  catch (error) { reply.error = localizedError(error); }
  if (!documents.has(doc.id)) return;
  if (doc.dirty !== doc.lastDirty) updateTitle(doc);
  send(doc, reply);
}

async function documentChanged(doc, message) {
  const accepted = await doc.changed(message);
  if (!documents.has(doc.id)) return;
  if (accepted === false) send(doc, {type:'requestResync'});
  if (doc.lastDirty !== doc.dirty) updateTitle(doc);
}
const fileErrors={'Cannot export PDF over the source document':'pdfExportFailed','无法识别文件编码，文件未打开。支持 UTF-8 和带 BOM 的 UTF-16。':'encodingError','文件包含混合换行符，暂无法安全编辑。':'mixedNewlines','文件在保存前再次发生变化，请重试。':'changedAgain','文件已被其他程序修改，未覆盖外部内容。':'changedBeforeSave','非法资源路径':'invalidResource','资源超出文档目录':'resourceOutside'};
function localizedError(error){const message=error.message||String(error);return fileErrors[message]?t(fileErrors[message]):message;}
function errorBox(doc,error){return dialog.showMessageBox(doc.win,{type:'error',message:localizedError(error)});}
function storePreferences(){const data=JSON.stringify(preferences);preferencesQueue=preferencesQueue.then(()=>fs.writeFile(path.join(app.getPath('userData'),'preferences.json'),data)).catch(()=>{});}
async function chooseOpen(win) {
  if (win?.isDestroyed() || win?.closing || win?.choosingFile) return;
  if (win) win.choosingFile = true;
  try {
    const options = {
      properties:['openFile','multiSelections'],
      filters:[{name:`Markdown / ${t('textFiles')}`,extensions:['md','markdown','mdown','txt']}]
    };
    const result = await (win ? dialog.showOpenDialog(win,options) : dialog.showOpenDialog(options));
    if (!result.canceled) for (const file of result.filePaths) await openDocument(file,win);
  } catch (error) {
    dialog.showErrorBox(t('openFailed'),localizedError(error));
  } finally {
    if (win) win.choosingFile = false;
  }
}
// Round-trip even for disk documents. This orders native menu actions after
// all edits already posted by the renderer without transferring its contents.
function snapshot(doc) {
  if (!doc.ready) return doc.capture(doc.source ? {sourceId:doc.source.id, version:doc.source.version} : {text:doc.text});
  return new Promise((resolve, reject) => {
    const action = randomUUID();
    const timer = setTimeout(() => {
      doc.requests.delete(action);
      reject(new Error(t('editorUnresponsive')));
    }, 10000);
    doc.requests.set(action, {timer, reply(message) {
      clearTimeout(timer);
      doc.requests.delete(action);
      if (message.failed) reject(new Error(t(message.replacement ? 'documentFailed' : 'pasteFailed')));
      else resolve(doc.capture(message));
    }});
    send(doc, {type:'requestContent', action});
  });
}
async function exportPDF(doc,file){
  if(doc.exportingPDF)return false;
  doc.exportingPDF=true;
  try {
    await require('./pdf-export.cjs').savePDF(doc.view.webContents,file,doc.file);
    return true;
  } catch(error){if(!doc.win.isDestroyed())await errorBox(doc,error);return false;}
  finally{doc.exportingPDF=false;}
}
async function choosePDFExport(doc){
  const defaultPath=doc.file?path.join(path.dirname(doc.file),path.parse(doc.file).name+'.pdf'):`${t('untitled')}.pdf`;
  const result=await dialog.showSaveDialog(doc.win,{defaultPath,filters:[{name:'PDF',extensions:['pdf']}],properties:['showOverwriteConfirmation']});
  if(!result.canceled&&result.filePath)await exportPDF(doc,result.filePath);
}
async function save(doc, saveAs = false, closing = false) {
  while (doc.saving) if (!await doc.saving.done) return false;
  if (doc.reloading || (doc.closing && !closing) || !documents.has(doc.id)) return false;
  const task = doc.saving = {};
  task.done = writeDocument(doc, saveAs, task).finally(() => { doc.saving = null; });
  return task.done;
}

async function writeDocument(doc, saveAs, task) {
  try {
    const saved = task.snapshot = await snapshot(doc);
    let file=doc.file;
    if(!file||saveAs){const result=await dialog.showSaveDialog(doc.win,{defaultPath:file||`${t('untitled')}.md`,filters:[{name:'Markdown',extensions:['md']},...(saveAs?[{name:'PDF',extensions:['pdf']}]:[]),{name:t('textFiles'),extensions:['txt']}],properties:['showOverwriteConfirmation']});if(result.canceled)return false;file=result.filePath;if(saveAs&&path.extname(file).toLowerCase()==='.pdf'){await exportPDF(doc,file);return false;}}
    const current=await fileHash(file);
    if(file===doc.file&&current!==doc.format.hash){const r=await dialog.showMessageBox(doc.win,{type:'warning',message:t('changedOrDeleted'),buttons:[t('cancel'),t('overwrite')],defaultId:0,cancelId:0});if(r.response!==1)return false;}
    const data = saved.state ? saved.state.encoded(doc.format) : encodeDocument(saved.text, doc.format);
    const hash = await atomicSave(file, data, current);
    const renamed = doc.file !== file;
    doc.saved(saved);
    doc.file=file;doc.format.hash=hash;updateTitle(doc);app.addRecentDocument(file);
    if (renamed) makeMenu();
    const state = saved.state || saved.original;
    const identity = state ? {sourceId:saved.id || doc.source.id, version:state.version} : {};
    send(doc,{type:'documentBase',base:`markdownre://document/${doc.token}/`, ...identity});
    return true;
  } catch(error){await errorBox(doc,error);return false;}
}

async function reloadDocument(doc) {
  if (doc.reloading) return;
  const result = {type:'reloadFinished', hasFile:!!doc.file};
  if (!doc.file || doc.saving || doc.closing) { send(doc, result); return; }
  doc.reloading = true;
  let next;
  try {
    const before = await snapshot(doc);
    if (doc.dirty) {
      const choice = await dialog.showMessageBox(doc.win, {
        type:'warning', message:t('confirmReload'), buttons:[t('cancel'), t('reloadDocument')], defaultId:0, cancelId:0
      });
      if (choice.response !== 1) return;
    }
    next = await openDocumentFile(doc.file);
    if (!documents.has(doc.id)) return;
    // The toolbar makes the editor inert during reload. Never discard late
    // input even if an edit command was already in flight from another menu.
    if (before.revision !== doc.revision) throw new Error(t('changedAgain'));
    closeSource(doc.source);
    doc.replace(next);
    next = null;
    Object.assign(result, doc.content);
    updateTitle(doc);
  } catch (error) {
    await errorBox(doc, error);
  } finally {
    closeSource(next?.source);
    doc.reloading = false;
    send(doc, result);
  }
}

async function confirmClose(doc) {
  try {
    while (doc.saving) if (!await doc.saving.done) return false;
    const before = await snapshot(doc);
    updateTitle(doc);
    if (before.revision !== doc.revision) return false;
    if (!doc.dirty) return true;
    const choice = await dialog.showMessageBox(doc.win, {
      type:'question', message:t('saveChanges'), detail:doc.file || `${t('untitled')}.md`,
      buttons:[t('save'),t('cancel'),t('discard')], defaultId:0, cancelId:1
    });
    if (choice.response === 2) return before.revision === doc.revision;
    if (choice.response !== 0 || !await save(doc, false, true)) return false;
    const after = await snapshot(doc);
    return !doc.dirty && after.revision === doc.revision;
  } catch (error) {
    // A permanent cache failure must never save the stale accepted prefix.
    // Keep retry available, and let the user explicitly abandon failed edits.
    if (error === doc.rejectedEdit) {
      const revision = doc.revision;
      const choice = await dialog.showMessageBox(doc.win, {
        type:'warning', message:localizedError(error), detail:doc.file || `${t('untitled')}.md`,
        buttons:[t('cancel'), t('discard')], defaultId:0, cancelId:0
      });
      return choice.response === 1 && revision === doc.revision && error === doc.rejectedEdit;
    }
    await errorBox(doc, error);
    return false;
  }
}
function createAppView(url) {
  const view = new WebContentsView({webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
  const contents = view.webContents;
  contents.setWindowOpenHandler(()=>({action:'deny'}));
  contents.on('will-navigate',(event,destination)=>{if(destination!==url)event.preventDefault();});
  contents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  contents.session.setPermissionCheckHandler(()=>false);
  return view;
}

function viewPreferences() {
  return {type:'preferences',...preferences,language:resolveLanguage(preferences.language)};
}

async function showStartPage() {
  const view = createAppView(START_PAGE);
  const win = tabs.attachStartPage(view);
  const page = {win,contents:view.webContents};
  startPage = page;
  page.contents.once('destroyed',()=>{if(startPage===page)startPage=null;});
  try {
    await page.contents.loadURL(START_PAGE);
  } catch (error) {
    if (!win.isDestroyed() && !win.active) throw error;
    return;
  }
  if (!win.isDestroyed() && !win.active) win.show();
}

async function openDocument(file, win){
  let pending, doc;
  try {
    if (win?.isDestroyed() || win?.closing) return;
    if (file) {
      file=await fs.realpath(file);
      if (win?.isDestroyed() || win?.closing) return;
      const existing=[...documents.values()].find(doc=>doc.file===file);
      if(existing){tabs.focus(existing);return;}
    }
    pending = file ? await openDocumentFile(file) : {text:'', format:{encoding:'utf8',bom:false,newline:'\n',hash:null}};
    if (win?.isDestroyed() || win?.closing) return;
    // Another request might have opened the same file while we decoded it.
    const duplicate = file && [...documents.values()].find(item => item.file === file);
    if (duplicate) { tabs.focus(duplicate); return; }
    const view=createAppView(UI);
    const contents=view.webContents;
    doc=Object.assign(new DocumentSession(pending), {view,id:contents.id,file,token:randomUUID(),requests:new Map(),closing:false,ready:false});
    documents.set(doc.id,doc);
    contents.on('render-process-gone',()=>{if(!doc.win.isDestroyed()){tabs.focus(doc);void errorBox(doc,new Error(t('editorStopped')));}});
    tabs.add(doc,win);
    pending = null;
    makeMenu();
    // Raise an existing window only at the user's request, never when a
    // background tab finishes loading after the user has switched windows.
    const firstShow = !doc.win.isVisible() && !doc.win.isMinimized();
    if (!firstShow && !doc.win.isFocused()) tabs.focus(doc);
    await contents.loadURL(UI);
    if (!documents.has(doc.id)) return;
    if(firstShow && doc.win.active===doc)tabs.focus(doc);
    if(file)app.addRecentDocument(file);
  } catch(error) {
    if (!doc || documents.has(doc.id)) dialog.showErrorBox(t('openFailed'),localizedError(error));
  } finally {
    if (pending?.source) closeSource(pending.source);
  }
}
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.svg':'image/svg+xml','.avif':'image/avif','.ico':'image/x-icon','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf'};
async function resource(request){
  try {
    const url=new URL(request.url);let file;
    if(url.host==='ui')file=await confinedPath(webRoot,decodeURIComponent(url.pathname.slice(1)||'index.html'));
    else if(url.host==='document'){
      const [,token,...parts]=url.pathname.split('/');const doc=[...documents.values()].find(d=>d.token===token);
      if(!doc?.file)return new Response('',{status:404});
      file=await confinedPath(path.dirname(doc.file),decodeURIComponent(parts.join('/')));
      if(!types[path.extname(file).toLowerCase()]?.startsWith('image/'))return new Response('',{status:403});
    } else return new Response('',{status:403});
    const headers={'Content-Type':types[path.extname(file).toLowerCase()]||'application/octet-stream','X-Content-Type-Options':'nosniff'};
    headers['Content-Security-Policy']=url.host==='document'?"default-src 'none'; sandbox":"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' markdownre: https: http: data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'";
    return new Response(await fs.readFile(file),{headers});
  }catch{return new Response('',{status:404});}
}
function focused(){return (BaseWindow.getFocusedWindow() || tabs.last())?.active;}
function setLanguage(value) {
  if (value !== 'system' && !languageNames[value]) return;
  preferences.language = value; storePreferences(); makeMenu();
  startPage?.contents.send('native-message',viewPreferences());
  for (const doc of documents.values()) { updateTitle(doc); send(doc, {type:'language',language:resolveLanguage(value)}); }
  for (const win of BaseWindow.getAllWindows()) {
    if (win.__markdownHelp) { win.setTitle(t('syntax')); void win.webContents.executeJavaScript(`window.__markdownREInitialLanguage=${JSON.stringify(resolveLanguage(value))}; window.setHelpLanguage?.(window.__markdownREInitialLanguage)`); }
    if (win.__markdownAbout) { win.setTitle(t('about')); void win.webContents.executeJavaScript(`window.__markdownREInitialLanguage=${JSON.stringify(resolveLanguage(value))}; window.setAboutLanguage?.(window.__markdownREInitialLanguage)`); }
  }
}
let aboutWindow;
function showAbout() {
  if (aboutWindow && !aboutWindow.isDestroyed()) { aboutWindow.focus(); return; }
  const win = new BrowserWindow({width:380,height:440,resizable:false,show:false,title:t('about'),icon:path.join(__dirname,'../macos/assets/MarkdownRE.png'),webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});
  aboutWindow=win; win.__markdownAbout=true;
  win.on('closed',()=>{if(aboutWindow===win)aboutWindow=null;});
  win.once('ready-to-show',()=>win.show());
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',event=>event.preventDefault());
  const query = new URLSearchParams({lang:resolveLanguage(preferences.language),version:app.getVersion(),theme:preferences.theme});
  void win.loadURL(`markdownre://ui/about.html?${query}`);
}
function updateWindowChecks(win) {
  const menu = Menu.getApplicationMenu()?.getMenuItemById('windowMenu')?.submenu;
  if (!menu) return;
  for (const item of menu.items) {
    if (item.type === 'checkbox') item.checked = item.id === `window-${win?.active?.id}`;
  }
}
app.on('browser-window-focus', (_event, win) => updateWindowChecks(win));

function documentMenuItems() {
  const docs = [...documents.values()];
  if (!docs.length) return [{label:t('noOpenDocuments'), enabled:false}];
  const names = docs.map(doc => doc.file ? path.basename(doc.file) : `${t('untitled')}.md`);
  const closeItems = [];
  const items = docs.map((doc, index) => {
    let label = names[index];
    if (names.indexOf(label) !== names.lastIndexOf(label)) label = doc.file || `${label} (${index + 1})`;
    if (process.platform !== 'darwin') label = label.replaceAll('&', '&&');
    closeItems.push({label,id:`close-window-${doc.id}`,click:()=>{
      if(!documents.has(doc.id))return;
      tabs.focus(doc);
      void tabs.close(doc);
    }});
    return {label,id:`window-${doc.id}`,type:'checkbox',checked:focused()===doc,click:()=>{
      if(documents.has(doc.id))tabs.focus(doc);
    }};
  });
  return [...items, {type:'separator'}, {label:t('closeDocument'), submenu:closeItems}];
}
const editCommands = new Set(['undo', 'redo', 'cut', 'copy', 'selectAll']);
function editItem(command, key) {
  return {id:command, label:t(command), accelerator:'CmdOrCtrl+' + key, click:(_item, win) => {
    win ||= BaseWindow.getFocusedWindow() || tabs.last();
    const doc = win?.active;
    if (doc && (doc.source || doc.promoting || command === 'undo' || command === 'redo')) {
      send(doc, {type:'edit', command});
      return;
    }
    const contents = doc?.view.webContents || win?.startView?.webContents || win?.webContents;
    if (contents && !contents.isDestroyed()) contents[command]();
  }};
}

function makeMenu(){Menu.setApplicationMenu(Menu.buildFromTemplate([
 ...(process.platform==='darwin'?[{role:'appMenu'}]:[]),
 {id:'file',label:t('file'),submenu:[{id:'newDocument',label:t('new'),accelerator:'CmdOrCtrl+N',click:(_item,win)=>openDocument(undefined,win?.tabs ? win : undefined)},{id:'openDocument',label:t('open'),accelerator:'CmdOrCtrl+O',click:(_item,win)=>chooseOpen(win?.tabs ? win : tabs.last())},{label:t('recent'),submenu:[{role:'recentDocuments',submenu:[{role:'clearRecentDocuments',label:t('clearRecent')}]}]},{type:'separator'},{label:t('save'),accelerator:'CmdOrCtrl+S',click:()=>{const d=focused();if(d)void save(d);}},{id:'saveAs',label:t('saveAs'),accelerator:'CmdOrCtrl+Shift+S',click:()=>{const d=focused();if(d)void save(d,true);}},{id:'exportPdf',label:t('exportPdf'),click:()=>{const d=focused();if(d)void choosePDFExport(d);}},...(process.platform==='win32'?[{type:'separator'},{id:'defaultApp',label:t('defaultApp'),click:()=>void openDefaultAppSettings({dialog,shell,win:BaseWindow.getFocusedWindow(),t})}]:[]),{type:'separator'},{accelerator:'CmdOrCtrl+W',label:t('close'),click:()=>{const d=focused();if(d)void tabs.close(d);else BaseWindow.getFocusedWindow()?.close();}},{role:'quit',label:t('quit')}]},
 {id:'edit',label:t('edit'),submenu:[editItem('undo','Z'),editItem('redo','Shift+Z'),{type:'separator'},
   editItem('cut','X'),editItem('copy','C'),{role:'paste',label:t('paste')},editItem('selectAll','A'),
   {type:'separator'},{label:t('find'),accelerator:'CmdOrCtrl+F',click:()=>{const d=focused();if(d)send(d,{type:'find'});}}]},
 {id:'view',label:t('view'),submenu:[...['preview','horizontal','vertical','editor'].map(layout=>({label:t(layout),click:()=>{const d=focused();if(d)send(d,{type:'layout',layout});}})),{type:'separator'},{label:t('language'),submenu:[{id:'language-system',type:'radio',label:t('systemLanguage'),checked:preferences.language==='system',click:()=>setLanguage('system')},{type:'separator'},...Object.entries(languageNames).map(([id,name])=>({id:`language-${id}`,type:'radio',label:name,checked:preferences.language===id,click:()=>setLanguage(id)}))]},{type:'separator'},{role:'togglefullscreen',label:t('fullscreen')}]},
 {id:'windowMenu',label:t('windowMenu'),submenu:documentMenuItems()},
 {id:'help',label:t('help'),submenu:[{id:'syntax',label:t('syntax'),click:()=>{const win=new BrowserWindow({title:t('syntax'),width:850,height:700,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});win.__markdownHelp=true;win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());void win.loadURL(`markdownre://ui/help.html?lang=${encodeURIComponent(resolveLanguage(preferences.language))}`);}},{id:'about',label:t('about'),click:showAbout}]},
]));}
async function start(){
  await fs.mkdir(app.getPath('userData'),{recursive:true});try{const p=JSON.parse(await fs.readFile(path.join(app.getPath('userData'),'preferences.json'),'utf8'));if(themes.has(p.theme))preferences.theme=p.theme;if(p.language==='system'||languageNames[p.language])preferences.language=p.language;for(const k of ['horizontal','vertical'])if(Number.isFinite(p[k])&&p[k]>=0.15&&p[k]<=0.85)preferences[k]=p[k];}catch{}
  protocol.handle('markdownre',resource);
  ipcMain.on('app-message',(event,message)=>{
    if (!event.senderFrame || event.senderFrame!==event.sender.mainFrame || !message || typeof message.type!=='string') return;
    if (event.sender===startPage?.contents && event.senderFrame.url===START_PAGE) {
      if (message.type==='ready') startPage.contents.send('native-message',viewPreferences());
      if (message.type==='openDocument') void chooseOpen(startPage.win);
      if (message.type==='newDocument' && !startPage.win.active) void openDocument(undefined,startPage.win);
      return;
    }
    const doc=documents.get(event.sender.id);
    if (!doc || event.senderFrame.url!==UI) return;
    switch(message.type){
      case 'tab':tabs.handle(doc,message);break;
      case 'displayReady':tabs.displayReady(doc);break;
      case 'ready': {
        void doc.settled().then(() => {
          if (!documents.has(doc.id)) return;
          doc.ready = true;
          updateTitle(doc);
          send(doc, viewPreferences());
          send(doc, {type:'document', ...doc.content, hasFile:!!doc.file, base:`markdownre://document/${doc.token}/`});
        });
        break;
      }
      case 'readSource':void readSource(doc, message);break;
      case 'copySource':void copySource(doc, message);break;
      case 'stageSource':void stageSource(doc, message);break;
      case 'abortSource':void doc.abortSource(message).catch(() => {});break;
      case 'editSource':void editSource(doc, message);break;
      case 'nativeEdit':
        if (doc.win.active === doc && editCommands.has(message.command)) doc.view.webContents[message.command]();
        break;
      case 'changed':void documentChanged(doc,message);break;
      case 'content':doc.requests.get(message.action)?.reply(message);break;
      case 'openDocument':if(doc.win.active===doc)void chooseOpen(doc.win);break;
      case 'reloadDocument':void reloadDocument(doc);break;
      case 'saveDocument':void save(doc);break;
      case 'theme':if(themes.has(message.theme)){preferences.theme=message.theme;storePreferences();for(const d of documents.values())send(d,{type:'theme',theme:message.theme});if(aboutWindow&&!aboutWindow.isDestroyed())void aboutWindow.webContents.executeJavaScript(`window.setAboutTheme?.(${JSON.stringify(message.theme)})`);}break;
      case 'ratios':for(const key of ['horizontal','vertical'])if(Number.isFinite(message[key])&&message[key]>=0.15&&message[key]<=0.85)preferences[key]=message[key];storePreferences();break;
      case 'openLink':try{const url=new URL(message.href);if(['https:','http:','mailto:'].includes(url.protocol))void shell.openExternal(url.href).catch(e=>errorBox(doc,e));}catch{}break;
    }
  });
  makeMenu();
  for (const file of [...earlyFiles,...documentArgs(process.argv)]) await openDocument(file);
  if (!tabs.last()) await showStartPage();
}
