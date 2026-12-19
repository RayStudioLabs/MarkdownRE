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
      ...files,...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
  });
  try {
    const current = async () => app.evaluate(({BaseWindow})=>BaseWindow.getAllWindows().map(win=>({
      bounds:win.getContentBounds(), active:win.active.id, ids:win.tabs.map(doc=>doc.id)
    })));
    const waitFor = async predicate => {
      for (let i=0;i<120;i++) {
        const windows = await current();
        if (predicate(windows)) return windows;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.fail(JSON.stringify(await current()));
    };
    const [initial] = await waitFor(w=>app.windows().length===3 && w.length===1 && w[0].ids.length===3);
    const [,b,c] = initial.ids;
    assert.equal(initial.active,c);
    const pages = app.windows();
    await Promise.all(pages.map(page=>page.waitForSelector('#preview h1',{state:'attached'})));
    const headings = await Promise.all(pages.map(page=>page.locator('#preview h1').textContent()));
    const page = pages[headings.indexOf('c.md')];
    await page.waitForSelector('.document-tab:nth-child(3).active');
    await page.locator('.tab-close').first().click();
    await waitFor(w=>w[0].ids.length===2);
    assert.equal((await current())[0].active,c);
    await page.locator('button[data-layout=editor]').click();
    await page.locator('.monaco-editor .view-lines').click();
    await page.keyboard.insertText('retained');
    await page.waitForSelector('.document-tab.active.dirty');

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
    await drop(false,target.bounds.x+12,target.bounds.y+12);
    await waitFor(w=>w.length===1 && w[0].active===c);
    assert.deepEqual((await current())[0].ids,[b,c]);
    await page.waitForSelector('.document-tab.active.dirty');
    await drop(false,target.bounds.x+200,target.bounds.y+150);
    await waitFor(w=>w.length===2);
    const opened = app.waitForEvent('window');
    await app.evaluate(({BaseWindow,Menu},id)=>{
      BaseWindow.getAllWindows().find(win=>win.active.id===id).setBounds({x:180,y:60,width:600,height:440});
      Menu.getApplicationMenu().getMenuItemById('newDocument').click();
    },c);
    await (await opened).waitForSelector('.document-tab:nth-child(2).active');
    const pair = (await waitFor(w=>w.some(v=>v.ids.length===2))).find(win=>win.ids.includes(c));
    assert.equal(pair.ids.length,2);
    await app.evaluate(({Menu},id)=>Menu.getApplicationMenu().getMenuItemById('window-'+id).click(),c);
    await page.waitForSelector('.document-tab:first-child.active.dirty');
    await drop(true,target.bounds.x+12,target.bounds.y+12);
    const [merged] = await waitFor(w=>w.length===1);
    assert.deepEqual(merged.ids,[b,...pair.ids]);
    assert.equal(merged.active,c);
    assert.match(await page.locator('.view-lines').innerText(),/retained/);
    console.log('PASS: background close, tab split, cross-window drop, most recent window and whole-window merge preserve edits');
  } finally {
    await app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:2});}).catch(()=>{});
    await app.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{ console.error(error); process.exitCode=1; });
