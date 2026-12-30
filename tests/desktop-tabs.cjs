const { _electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const root = path.resolve(__dirname,'..');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'markdownre-tabs-'));
  const files = ['a.md','b.md','c.md'].map(name => path.join(dir,name));
  for (const file of files) await fs.writeFile(file,'# '+path.basename(file));
  const app = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [root]),'--user-data-dir='+path.join(dir,'profile'),
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
  });
  try {
    const current = async () => app.evaluate(({BaseWindow})=>BaseWindow.getAllWindows().map(win=>({
      id:win.id, bounds:win.getContentBounds(), active:win.active?.id, displayed:win.displayed?.id,
      painted:win.active?.painted, ids:win.tabs.map(doc=>doc.id)
    })));
    const waitFor = async predicate => {
      for (let i=0;i<120;i++) {
        const windows = await current();
        if (predicate(windows)) return windows;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.fail(JSON.stringify(await current()));
    };
    const start = await app.firstWindow();
    await start.waitForSelector('#start-open');
    const [empty] = await current();
    assert.deepEqual(empty.ids,[]);
    assert.equal(empty.active,undefined);
    assert.equal(await start.locator('#toolbar').isVisible(),false);
    assert.deepEqual(await app.evaluate(({Menu})=>
      Menu.getApplicationMenu().getMenuItemById('windowMenu').submenu.items.map(item=>item.enabled)),[false]);

    const selectFiles = result => app.evaluate(({dialog}, result) => {
      globalThis.pickerParent = new Promise(resolve => {
        dialog.showOpenDialog = async (win,options) => {
          resolve({id:win.id, properties:options.properties});
          return result;
        };
      });
    },result);
    const pickerParent = () => app.evaluate(()=>globalThis.pickerParent);
    await selectFiles({canceled:true,filePaths:[]});
    await start.locator('#start-open').click();
    assert.deepEqual(await pickerParent(),{id:empty.id,properties:['openFile','multiSelections']});
    assert.deepEqual(await current(),[empty]);

    await selectFiles({canceled:false,filePaths:[files[0]]});
    const firstTab = app.waitForEvent('window');
    await start.locator('#start-open').click();
    const first = await firstTab;
    await first.waitForSelector('#preview h1');
    assert.equal(await first.locator('#preview h1').textContent(),'a.md');
    assert.equal(await first.locator('.document-tab.active .tab-name').textContent(),'a.md');
    assert.equal((await pickerParent()).id,empty.id);
    const [single] = await waitFor(w=>w.length===1 && w[0].ids.length===1);
    assert.equal(single.id,empty.id);
    assert(start.isClosed());

    await selectFiles({canceled:false,filePaths:files.slice(1)});
    await app.evaluate(({BaseWindow,Menu}, id)=>{
      const win = BaseWindow.getAllWindows().find(win=>win.id===id);
      Menu.getApplicationMenu().getMenuItemById('openDocument').click(undefined,win);
    },empty.id);
    const [initial] = await waitFor(w=>app.windows().length===3 && w.length===1 && w[0].ids.length===3);
    assert.equal((await pickerParent()).id,empty.id);
    assert.equal(initial.id,empty.id);
    const [a,b,c] = initial.ids;
    assert.equal(initial.active,c);
    const pages = app.windows();
    await Promise.all(pages.map(page=>page.waitForSelector('#preview h1',{state:'attached'})));
    const headings = await Promise.all(pages.map(page=>page.locator('#preview h1').textContent()));
    const page = pages[headings.indexOf('c.md')];
    await page.waitForSelector('.document-tab:nth-child(3).active');
    const other = pages[headings.indexOf('b.md')];
    const dragActive = async (to,fraction,expected,cancel=false) => {
      await page.locator('.document-tab.active .tab-select').hover();
      const box = await page.locator('.document-tab').nth(to).boundingBox();
      await page.mouse.down();
      await page.mouse.move(box.x+box.width*fraction,box.y+box.height/2);
      const marker = page.locator('#tab-insertion');
      await marker.waitFor({state:'visible'});
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
      await marker.waitFor({state:'hidden'});
      await page.waitForFunction(ids=>[...document.querySelectorAll('.document-tab')]
        .map(el=>el.dataset.id).join()===ids.join(),expected);
      const state = await current();
      assert.equal(state.length,1);
      assert.equal(state[0].id,initial.id);
      assert.deepEqual(state[0].ids,expected);
      assert.equal(state[0].displayed,c);
      assert.equal(state[0].active,c);
    };
    await dragActive(0,.2,[a,b,c],true);
    await dragActive(0,.2,[c,a,b]);
    await dragActive(1,.8,[a,c,b]);
    await dragActive(2,.8,[a,b,c]);
    assert.equal(app.windows().length,3);
    await page.locator('.tab-close').first().click();
    await waitFor(w=>w[0].ids.length===2);
    assert.equal((await current())[0].active,c);
    await page.locator('button[data-layout=editor]').click();
    await page.locator('.monaco-editor .view-lines').click();
    await page.keyboard.insertText('retained');
    await page.waitForSelector('.document-tab.active.dirty');
    await dragActive(0,.2,[c,b]);
    await dragActive(1,.8,[b,c]);
    assert.match(await page.locator('.view-lines').innerText(),/retained/);
    console.log('PASS mouse reorder left, middle and right, cancel, active editor and unsaved text');

    // Send screen coordinates through the same bridge used by pointer capture.
    const drop = (all,x,y) => page.evaluate(({all,x,y})=>{
      const id = document.querySelector('.document-tab.active').dataset.id;
      for (const action of ['start','end']) window.desktopBridge.postMessage({type:'tab',action,id,all,x,y});
    },{all,x,y});
    await drop(false,initial.bounds.x+150,initial.bounds.y+180);
    await waitFor(w=>w.length===2);
    await app.evaluate(({BaseWindow},id)=>{
      for (const win of BaseWindow.getAllWindows()) {
        win.setBounds({x:win.active.id===id?180:0,y:60,width:600,height:440});
      }
    },c);
    const target = (await current()).find(win=>win.active===b);
    const cross = action => page.evaluate(({action,x,y})=>{
      const id = document.querySelector('.document-tab.active').dataset.id;
      window.desktopBridge.postMessage({type:'tab',action,id,all:false,x,y});
    },{action,x:target.bounds.x+50,y:target.bounds.y+12});
    await cross('start');
    const line = other.locator('#tab-insertion');
    await line.waitFor({state:'visible'});
    const left = (await other.locator('.document-tab').boundingBox()).x;
    assert.ok(Math.abs((await line.boundingBox()).x + 1 - left) < 1.5);
    await cross('cancel');
    await line.waitFor({state:'hidden'});
    assert.equal((await current()).length,2);
    // Opening the unsaved-changes prompt can interrupt pointer capture.
    // A delayed mouseup must neither transfer the tab nor leave a marker.
    await cross('start');
    await line.waitFor({state:'visible'});
    await app.evaluate(({dialog,Menu},id)=>new Promise(shown=>{
      const original = dialog.showMessageBox;
      dialog.showMessageBox = () => new Promise(resolve=>{
        globalThis.cancelTabClose = () => {
          dialog.showMessageBox = original;
          resolve({response:1});
        };
        shown();
      });
      Menu.getApplicationMenu().getMenuItemById('close-window-'+id).click();
    }),c);
    await cross('end');
    await line.waitFor({state:'hidden'});
    await app.evaluate(()=>globalThis.cancelTabClose());
    assert.equal((await current()).length,2);
    await cross('start');
    await line.waitFor({state:'visible'});
    await cross('end');
    await waitFor(w=>w.length===1 && w[0].active===c);
    assert.deepEqual((await current())[0].ids,[c,b]);
    await page.waitForSelector('.document-tab.active.dirty');
    await drop(false,target.bounds.x+200,target.bounds.y+150);
    const split = await waitFor(w=>w.length===2);
    // Keep a pointer captured on the old tab strip while New loads.
    const gesture = action => other.evaluate(({action,id})=>{
      window.desktopBridge.postMessage({type:'tab', action, id, x:0, y:0});
    },{action,id:String(b)});
    await gesture('start');
    // The menu's own window takes precedence over the most recent one. Check
    // the instant after the click, before the new renderer can become ready.
    const extra = app.waitForEvent('window');
    const creating = await app.evaluate(({BaseWindow,Menu},id)=>{
      const win = BaseWindow.getAllWindows().find(win=>win.active.id===id);
      Menu.getApplicationMenu().getMenuItemById('newDocument').click(undefined,win);
      return {ids:BaseWindow.getAllWindows().map(w=>w.id), selected:win.active.id,
        visible:win.displayed.id, count:win.tabs.length, ready:win.active.ready};
    },b);
    assert.deepEqual(creating.ids.sort(),split.map(w=>w.id).sort());
    assert.equal(creating.count,2);
    assert.notEqual(creating.selected,b);
    assert.equal(creating.visible,b);
    assert.equal(creating.ready,false);
    const extraPage = await extra;
    await waitFor(w=>w.some(v=>v.id===target.id && v.painted && v.active===creating.selected));
    assert.equal((await current()).find(v=>v.id===target.id).displayed,b);
    await other.waitForSelector('#tab-bar.pending .document-tab:nth-child(2).active');
    await gesture('cancel');
    await extraPage.waitForSelector('.document-tab:nth-child(2).active');
    await waitFor(w=>w.length===2 && w.some(v=>v.id===target.id && v.displayed===creating.selected));
    await extraPage.locator('.document-tab.active .tab-close').click();
    await waitFor(w=>w.length===2 && w.some(v=>v.id===target.id && v.displayed===b && v.ids.length===1));
    await app.evaluate(({Menu},id)=>Menu.getApplicationMenu().getMenuItemById('window-'+id).click(),c);
    await page.waitForSelector('.document-tab.active.dirty');
    await page.locator('.monaco-editor .view-lines').click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('before');
    const opened = app.waitForEvent('window');
    await app.evaluate(({BaseWindow,Menu},id)=>{
      BaseWindow.getAllWindows().find(win=>win.active.id===id).setBounds({x:180,y:60,width:600,height:440});
      Menu.getApplicationMenu().getMenuItemById('newDocument').click();
    },c);
    await (await opened).waitForSelector('.document-tab:nth-child(2).active');
    const pair = (await waitFor(w=>w.some(v=>v.ids.length===2 && v.displayed===v.active))).find(win=>win.ids.includes(c));
    assert.equal(pair.ids.length,2);
    await app.evaluate(({Menu},id)=>Menu.getApplicationMenu().getMenuItemById('window-'+id).click(),c);
    await page.waitForSelector('.document-tab:first-child.active.dirty');
    await page.keyboard.insertText('after');
    await page.waitForFunction(()=>document.querySelector('.view-lines').innerText.includes('beforeafter'));
    // Dropping over the document still appends the group in order.
    await drop(true,target.bounds.x+12,target.bounds.y+120);
    const [merged] = await waitFor(w=>w.length===1);
    assert.deepEqual(merged.ids,[b,...pair.ids]);
    assert.equal(merged.active,c);
    assert.match(await page.locator('.view-lines').innerText(),/retained/);
    console.log('PASS: New in menu window and most recent window, continuous tab strip, in-place open, split, close and merge preserve edits');
  } finally {
    await app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:2});}).catch(()=>{});
    await app.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{ console.error(error); process.exitCode=1; });
