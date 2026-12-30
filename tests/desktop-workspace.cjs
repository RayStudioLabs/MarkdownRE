const {_electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function waitFor(read, condition) {
  const end = Date.now() + 40000;
  let value;
  do {
    value = await read();
    if (condition(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 80));
  } while (Date.now() < end);
  assert.fail('Workspace did not settle: ' + String(JSON.stringify(value)).slice(0,2000));
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'markdownre-workspace-')));
  const profile = path.join(dir,'profile');
  const manifest = path.join(profile,'workspace-v1.json');
  const bodies = path.join(profile,'workspace-v1.documents');
  const [a,b,c,d] = ['编辑 100%.md','B.md','C.md','D.md'].map(name=>path.join(dir,name));
  const incoming = path.join(dir,'Incoming.md');
  await fs.writeFile(a,Buffer.from('\ufeff# Original A\r\n\r\nPrivate 😀','utf16le').swap16());
  await fs.writeFile(b,'# Original B');
  await fs.writeFile(c,'# Recovered C');
  await fs.writeFile(d,'# Extra D');
  await fs.writeFile(incoming,'一条很长的记录\n'.repeat(100000));
  let app;
  async function launch(...files) {
    app = await _electron.launch({
      executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
      args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [root]), '--user-data-dir='+profile, ...files,
        ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
    });
  }
  const read = async () => JSON.parse(await fs.readFile(manifest, 'utf8'));
  const windows = () => app.evaluate(({BaseWindow}) =>
    BaseWindow.getAllWindows().filter(win=>win.tabs).map(win=>({
      id:win.id, bounds:win.getNormalBounds(), active:win.active?.id, focus:win.isFocused(), visible:win.isVisible(),
      displayed:win.displayed?.id, activeFile:win.active?.file, tabs:win.tabs.map(doc=>({
        id:doc.id,file:doc.file,ready:doc.ready,dirty:doc.dirty,layout:doc.layout,
        deferred:!!doc.deferred,view:!!doc.view, length:doc.source?.length
      }))
    })));
  const ready = win => win.active && win.active === win.displayed && win.tabs.find(t=>t.id===win.active)?.ready;
  const menu = (key,id) => app.evaluate(({Menu},key) => Menu.getApplicationMenu().getMenuItemById(key).click(),key+id);
  const select = async id => {
    await menu('window-',id);
    await waitFor(windows,ws=>ws.some(w=>w.active===id && ready(w)));
  };
  const pageFor = id => waitFor(async () => {
    for (const page of app.windows()) {
      const active = await page.evaluate(()=>document.querySelector('#tab-bar:not(.pending) .document-tab.active')?.dataset.id).catch(()=>{});
      if (active === String(id)) return page;
    }
  }, Boolean);
  const edit = async page => {
    await page.locator('[data-layout=editor]').click();
    await page.locator('.monaco-editor .view-lines').click({position:{x:5,y:10}});
    await page.keyboard.press('End');
  };
  const discard = () => app.evaluate(({dialog}) => {
    dialog.showMessageBox=async()=>({response:2});
  });
  try {
    await launch(b,a,c);
    const [initial] = await waitFor(windows,ws=>ws.length===1 && ws[0].tabs.length===3 && ready(ws[0]));
    const [,first,last] = initial.tabs;
    const third = await pageFor(last.id);
    await third.evaluate(({id,x,y})=>{
      for (const action of ['start','end']) window.desktopBridge.postMessage({type:'tab',action,id,all:false,x,y});
    },{id:String(last.id), x:initial.bounds.x+220,y:initial.bounds.y+220});
    await waitFor(windows,ws=>ws.length===2 && ws.every(ready));
    await app.evaluate(({BaseWindow},file)=>{
      for (const win of BaseWindow.getAllWindows()) win.setBounds({
        x:win.active.file===file ? 120 : 30, y:75,width:670,height:445
      });
    },c);
    await select(first.id);
    const page = await pageFor(first.id);
    await edit(page);
    await page.keyboard.insertText(' unsaved');
    await page.waitForSelector('.document-tab.active.dirty');
    // Put A before B. The active view stays the same, but the next
    // checkpoint and the fresh process must see the new order.
    await page.locator('.document-tab:nth-child(2).active .tab-select').hover();
    await page.mouse.down();
    await page.mouse.move(45,15);
    await page.waitForSelector('#tab-insertion');
    await page.mouse.up();
    await page.waitForSelector('.document-tab:first-child.active.dirty');
    await waitFor(async()=>read().catch(()=>null), saved=>saved?.windows.some(group=>
      group.tabs.length===2 && group.selected===0 && group.tabs[0].file===a && group.tabs[0].dirty));
    const created = app.waitForEvent('window');
    await app.evaluate(({BaseWindow,Menu},id)=>{
      const win = BaseWindow.getAllWindows().find(w=>w.active.id===id);
      Menu.getApplicationMenu().getMenuItemById('newDocument').click(undefined,win);
    },first.id);
    const draft = await created;
    await edit(draft);
    await waitFor(async()=>read().catch(()=>null), saved=>saved?.windows.length===2 &&
      saved.windows.at(-1).tabs.length===3 && saved.windows.at(-1).tabs[0].dirty);
    const large = '长草稿 🌍\n'.repeat(100000) + 'END';
    await draft.evaluate(text=>{
      // Hold one editor's reply to check the other editors cannot accept a
      // second paste after their state has already been collected.
      const original = window.receiveNative;
      window.receiveNative = event => {
        if (event.type === 'requestContent' && !window.releaseReply) {
          window.releaseReply = () => original(event);
        } else original(event);
      };
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain',text);
      document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    },large);
    const exiting = app.waitForEvent('close');
    await app.evaluate(({app})=>app.quit()); // Paste is still in flight.
    await draft.waitForFunction(()=>!!window.releaseReply);
    assert.ok(await page.evaluate(()=>document.getElementById('app').inert));
    assert.ok(await draft.evaluate(()=>document.getElementById('app').inert));
    // A desktop environment can send late activation and geometry events
    // during quit. They must not change the saved front window.
    await app.evaluate(({BaseWindow})=>{
      const other = BaseWindow.getAllWindows().find(w=>w.tabs?.length===1);
      for (const event of ['move','resize','focus']) other.emit(event);
    });
    await draft.evaluate(()=>window.releaseReply());
    await exiting;
    app = null;
    const firstRun = await read();
    const [back,front] = firstRun.windows;
    assert.deepEqual(back.tabs.map(tab=>tab.file),[c]);
    assert.deepEqual(front.tabs.map(tab=>tab.file),[a,b,undefined]);
    assert.equal(front.selected,2);
    assert.deepEqual(front.tabs.map(t=>t.layout),['editor','preview','editor']);
    assert.deepEqual(front.tabs.map(t=>t.dirty),[true,false,true]);
    assert.ok(JSON.stringify(firstRun).length<4096);
    assert.equal(await fs.readFile(path.join(bodies,front.tabs[2].body.name),'utf8'),'\ufeff'+large);
    assert.equal((await fs.readFile(a)).swap16().toString('utf16le'),'\ufeff# Original A\r\n\r\nPrivate 😀');
    console.log('PASS two-window autosave and immediate quit during 100,000-line paste');

    await fs.writeFile(a,'externally changed A');
    await fs.writeFile(b,'# Latest B');
    await fs.unlink(c);
    await launch();
    const restored = await waitFor(windows,ws=>ws.length===2 && ws.every(ready));
    const active = restored.find(w=>w.tabs.length===3);
    // A headless display may have no window manager to grant focus.
    if (restored.some(w=>w.focus)) assert.ok(active.focus);
    assert.deepEqual(active.tabs.map(t=>t.file),[a,b,undefined]);
    assert.equal(active.active,active.tabs[2].id);
    assert.deepEqual(active.tabs.map(t=>t.deferred),[true,true,false]);
    assert.deepEqual(active.tabs.map(t=>t.view),[false,false,true]);
    // Some window managers add their own title bar or constrain the work area.
    assert.ok(Math.abs(active.bounds.width-front.bounds.width) < 40);
    assert.ok(Math.abs(active.bounds.height-front.bounds.height) < 100);
    const largePage = await pageFor(active.active);
    await largePage.waitForSelector('#editor[data-source=disk] .monaco-editor');
    assert.equal(await app.evaluate(async ({BaseWindow}, expected)=>{
      const doc = BaseWindow.getAllWindows().find(w=>w.tabs.length===3).active;
      return doc.dirty && doc.layout==='editor' && !doc.text && await doc.source.text()===expected;
    },large),true);
    const fromC = restored.find(w=>w.activeFile===c);
    assert.ok(fromC.tabs[0].dirty);
    const restoredC = await pageFor(fromC.active);
    await restoredC.waitForSelector('#workspace-message[data-i18n-text="workspaceRecovered"]');
    assert.equal(await restoredC.locator('#preview h1').textContent(),'Recovered C');
    await select(active.tabs[0].id);
    const changed = await pageFor(active.tabs[0].id);
    await changed.waitForSelector('#workspace-message[data-i18n-text="workspaceConflict"]');
    await changed.waitForFunction(()=>document.querySelector('.view-lines')?.innerText.includes('unsaved'));
    const prompt = await app.evaluate(({Menu,dialog})=>new Promise(resolve=>{
      dialog.showMessageBox=async (_win,options)=>{resolve(options.buttons.length);return {response:0};};
      Menu.getApplicationMenu().getMenuItemById('file').submenu.items.find(item=>item.accelerator==='CmdOrCtrl+S').click();
    }));
    assert.equal(prompt,2);
    assert.equal(await fs.readFile(a,'utf8'),'externally changed A');
    await select(active.tabs[1].id);
    const latest = await pageFor(active.tabs[1].id);
    await latest.waitForSelector('#preview h1');
    assert.equal(await latest.locator('#preview h1').textContent(),'Latest B');
    const batchDone = app.waitForEvent('close');
    await app.evaluate(({app}, files)=>{
      const args = app.isPackaged ? [process.execPath] : [process.execPath,app.getAppPath()];
      app.emit('second-instance',{},[...args,...files],process.cwd());
      app.quit(); // Before the first asynchronous open finishes.
    },[incoming,d]);
    await batchDone;
    app = null;
    const batch = (await read()).windows.at(-1);
    assert.deepEqual(batch.tabs.slice(-2).map(t=>t.file),[incoming,d]);
    assert.equal(batch.tabs[batch.selected].file,d);
    console.log('PASS lazy inactive tabs, selected layouts, deleted original, external edit conflict and latest clean original');

    await launch(c,a,b,a,d); // c's original is still missing.
    const combined = await waitFor(windows,ws=>ws.length===2 && ws.some(w=>w.activeFile===d && ready(w)));
    const primary = combined.find(w=>w.activeFile===d);
    assert.deepEqual(primary.tabs.map(t=>t.file),[a,b,undefined,incoming,d]);
    const hidden = primary.tabs.find(t=>t.file===incoming);
    assert.ok(hidden.deferred && !hidden.view);
    await fs.unlink(incoming);
    const cancelled = await app.evaluate(({Menu,dialog},id)=>new Promise(resolve=>{
      dialog.showMessageBox=async (_win,options)=>{resolve(options.detail);return {response:1};};
      Menu.getApplicationMenu().getMenuItemById('close-window-'+id).click();
    }),hidden.id);
    assert.equal(cancelled,incoming);
    await waitFor(windows,ws=>ws.flatMap(w=>w.tabs).some(t=>t.id===hidden.id && t.dirty));
    await select(hidden.id);
    const recovered = await pageFor(hidden.id);
    await recovered.waitForSelector('#workspace-message[data-i18n-text="workspaceRecovered"]');
    await app.evaluate(({Menu,dialog})=>{
      dialog.showMessageBox=async()=>({response:1}); // Confirm restoring the missing file.
      Menu.getApplicationMenu().getMenuItemById('file').submenu.items.find(item=>item.accelerator==='CmdOrCtrl+S').click();
    });
    await recovered.waitForSelector('#workspace-notice',{state:'hidden'});
    assert.equal(await fs.readFile(incoming,'utf8'),'一条很长的记录\n'.repeat(100000));
    await discard();
    await menu('close-window-',hidden.id);
    await waitFor(windows,ws=>ws.flatMap(w=>w.tabs).length===5);
    const other = combined.find(w=>w.activeFile===c);
    // A later launch may use a different working directory. A relative
    // argument should focus the already restored draft in that directory.
    await app.evaluate(({app}, {cwd,name})=>{
      const args = app.isPackaged ? [process.execPath] : [process.execPath,app.getAppPath()];
      app.emit('second-instance', {}, [...args,name], cwd);
    },{cwd:dir,name:path.basename(a)});
    const focused = await waitFor(windows,ws=>ws.some(w=>w.activeFile===a && ready(w)));
    assert.equal(focused.flatMap(w=>w.tabs).length,5);
    assert.ok(focused.flatMap(w=>w.tabs).find(t=>t.file===a).dirty);
    await discard();
    // A separate window close and an explicit tab close must not be resurrected.
    await app.evaluate(({BaseWindow},id)=>BaseWindow.getAllWindows().find(w=>w.id===id).close(), other.id);
    await waitFor(windows,ws=>ws.length===1);
    await menu('close-window-',primary.tabs[1].id);
    await waitFor(windows,ws=>ws[0].tabs.length===3);
    await select(primary.tabs.at(-1).id);
    const original = await pageFor(primary.tabs.at(-1).id);
    await waitFor(async()=>read().catch(()=>null),s=>s?.windows.length===1 && s.windows[0].tabs.length===3);
    const old = await fs.readFile(manifest);
    await fs.rename(bodies, bodies+'.saved');
    try {
      await fs.writeFile(bodies,'simulated failure');
      await edit(original);
      await original.keyboard.insertText(' recovery');
      await app.evaluate(({app})=>app.quit());
      await original.waitForSelector('#workspace-message[data-i18n-text="workspaceSaveFailed"]');
      await original.waitForFunction(()=>!document.getElementById('app').inert && document.activeElement.closest('.monaco-editor'));
      await original.keyboard.insertText(' resumed');
      assert.deepEqual(await fs.readFile(manifest),old);
      assert.equal((await windows())[0].tabs.length,3);
    } finally {
      await fs.unlink(bodies).catch(()=>{});
      await fs.rename(bodies+'.saved',bodies);
    }
    const quit = app.waitForEvent('close');
    await app.evaluate(({BaseWindow})=>BaseWindow.getAllWindows().find(w=>w.tabs).close());
    await quit;
    app = null;
    const final = await read();
    assert.deepEqual(final.windows.map(win=>win.tabs.map(t=>t.file)),[[a,undefined,d]]);
    assert.equal(final.windows[0].tabs[2].dirty,true);
    assert.equal(await fs.readFile(d,'utf8'),'# Extra D');
    await launch();
    const [lastWindow] = await waitFor(windows,ws=>ws.length===1 && ready(ws[0]));
    assert.equal(lastWindow.activeFile,d);
    const lastPage = await pageFor(lastWindow.active);
    await lastPage.waitForFunction(()=>document.querySelector('.view-lines')?.innerText.replaceAll('\u00a0',' ').includes('recovery resumed'));
    const lazy = lastWindow.tabs[1];
    assert.ok(lazy.deferred && lazy.dirty);
    await fs.rename(bodies,bodies+'.offline');
    await menu('window-',lazy.id);
    await waitFor(windows,ws=>ws[0].displayed===lazy.id && ws[0].tabs.length===3);
    const blocked = await pageFor(lazy.id);
    await blocked.waitForSelector('#retry-workspace');
    assert.equal(await blocked.locator('#toolbar').isVisible(),false);
    await fs.rename(bodies+'.offline',bodies);
    await blocked.click('#retry-workspace');
    await waitFor(windows,ws=>ready(ws[0]) && ws[0].tabs[1].dirty && ws[0].tabs[1].length===large.length);
    await blocked.waitForSelector('#editor[data-source=disk] .monaco-editor');
    await select(lastWindow.active);
    await discard();
    for (const tab of lastWindow.tabs.slice(0,-1)) {
      await menu('close-window-',tab.id);
      await waitFor(windows,ws=>!ws[0].tabs.some(t=>t.id===tab.id));
    }
    const closed = app.waitForEvent('close');
    await menu('close-window-',lastWindow.active);
    await closed;
    app = null;
    assert.deepEqual((await read()).windows,[]);
    await launch();
    await (await app.firstWindow()).waitForSelector('#start-new');
    console.log('PASS startup arguments, deduplication, failed checkpoint cancellation, final window restore and explicit removal');

    // The profile stays unwritable even after every tab was closed. Cancel
    // brings back the start page, then a deliberate Quit must still work.
    await (await app.firstWindow()).click('#start-new');
    const [empty] = await waitFor(windows,ws=>ws.length===1 && ready(ws[0]));
    await fs.rename(manifest,manifest+'.saved');
    await fs.mkdir(manifest);
    await app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:0});});
    await menu('close-window-',empty.active);
    await waitFor(windows,ws=>ws.length===1 && ws[0].visible && !ws[0].tabs.length && ws[0].id!==empty.id);
    const exit = app.waitForEvent('close',{timeout:10000});
    await app.evaluate(({dialog,app})=>{
      dialog.showMessageBox=async()=>({response:1});
      app.quit();
    });
    await exit;
    app = null;
    console.log('PASS persistent write failure allows cancel or quit after closing the last tab');
  } finally {
    if (app) await app.evaluate(({app})=>app.exit(1)).catch(()=>{});
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{ console.error(error); process.exitCode=1; });
