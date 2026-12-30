const {createRequire}=require('node:module');const fs=require('node:fs/promises');const os=require('node:os');const path=require('node:path');const assert=require('node:assert/strict');
const {_electron}=require('playwright');
(async()=>{const root=path.resolve(__dirname,'..');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'markdownre-smoke-'));const file=path.join(dir,'note.md');await fs.mkdir(path.join(dir,'图片和附件'));const image=path.join(root,'macos/assets/MarkdownRE.png');
await Promise.all([fs.copyFile(image,path.join(dir,'pic.png')),fs.copyFile(image,path.join(dir,'图片和附件','image 5.png')),fs.copyFile(image,path.join(dir,'图片和附件','100%.png')),fs.copyFile(image,path.join(dir,'图片和附件','a%20b.png'))]);
await fs.writeFile(file,'# 原文\n\nPath: "/Users/me/com~apple~CloudDocs"\n\n![pic](pic.png)\n\n![space](图片和附件/image%205.png)\n\n![percent](图片和附件/100%25.png)\n\n![literal escape](图片和附件/a%2520b.png)\n');
const application=await _electron.launch({executablePath:process.env.ELECTRON_TEST_BINARY||require('electron'),args:[...(process.env.ELECTRON_TEST_PACKAGED?[]:[root]),`--user-data-dir=${path.join(dir,'profile')}`,file,...(process.env.ELECTRON_TEST_CONTAINER?['--no-sandbox','--disable-gpu']:[])]});
try{await application.evaluate(({dialog})=>{globalThis.__dialogs=[];dialog.showMessageBox=async(_win,options)=>{globalThis.__dialogs.push(options||_win);return {response:1};};});const page=await application.firstWindow();const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')console.log('CONSOLE',m.text());});await page.waitForSelector('#preview h1');assert.equal(await page.locator('#preview h1').textContent(),'原文');assert.match(await page.locator('#preview').innerText(),/com~apple~CloudDocs/);assert.equal(await page.locator('#preview del').count(),0);await page.waitForFunction(()=>{const images=[...document.querySelectorAll('#preview img')];return images.length===4&&images.every(image=>image.complete&&image.naturalWidth>0);});assert.equal(await page.evaluate(()=>typeof window.require),'undefined');
await page.locator('[data-layout="editor"]').click();await page.locator('.monaco-editor .view-lines').click({position:{x:40,y:10}});await page.keyboard.press(process.platform==='darwin'?'Meta+A':'Control+A');await page.keyboard.type('# Edited\n\nSaved from Electron');await page.waitForFunction(()=>document.title!==undefined);
const pdf=path.join(dir,'export.pdf');await application.evaluate(({dialog,Menu,BaseWindow},pdfPath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:pdfPath});const win=BaseWindow.getAllWindows()[0];win.focus();const file=Menu.getApplicationMenu().getMenuItemById('file');file.submenu.getMenuItemById('exportPdf').click();},pdf);
for(let i=0;i<100;i++){try{if((await fs.stat(pdf)).size>100)break;}catch{}await new Promise(r=>setTimeout(r,100));}assert.equal((await fs.readFile(pdf)).subarray(0,5).toString(),'%PDF-');assert.match(await fs.readFile(file,'utf8'),/# 原文/);if(process.env.MARKDOWNRE_PDF_COPY)await fs.copyFile(pdf,process.env.MARKDOWNRE_PDF_COPY);
const pdfAs=path.join(dir,'save-as.pdf');await application.evaluate(({dialog,Menu,BaseWindow},pdfPath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:pdfPath});BaseWindow.getAllWindows()[0].focus();Menu.getApplicationMenu().getMenuItemById('file').submenu.getMenuItemById('saveAs').click();},pdfAs);
for(let i=0;i<100;i++){try{if((await fs.stat(pdfAs)).size>100)break;}catch{}await new Promise(r=>setTimeout(r,100));}assert.equal((await fs.readFile(pdfAs)).subarray(0,5).toString(),'%PDF-');assert.match(await fs.readFile(file,'utf8'),/# 原文/);
await page.locator('#save-file').click();
for(let i=0;i<100;i++){if((await fs.readFile(file,'utf8')).includes('Saved from Electron'))break;await new Promise(r=>setTimeout(r,100));}assert.match(await fs.readFile(file,'utf8'),/Saved from Electron/);
await page.locator('[data-layout="preview"]').click();await page.waitForSelector('#preview h1');assert.equal(await page.locator('#preview h1').textContent(),'Edited');assert.deepEqual(errors,[]);await page.screenshot({path:path.join(os.tmpdir(),'markdownre-electron-preview.png')});
await page.locator('[data-layout="editor"]').click();
await page.locator('.monaco-editor .view-lines').click({position:{x:40,y:10}});
await page.keyboard.type(' dirty');
await page.waitForSelector('.document-tab.active.dirty');
// Explicitly close the tab (a native window close would suspend the session).
await application.evaluate(({BaseWindow, Menu, dialog})=>new Promise(resolve=>{
  dialog.showMessageBox=async()=>{resolve();return {response:1};};
  const doc = BaseWindow.getAllWindows().find(win=>win.active).active;
  Menu.getApplicationMenu().getMenuItemById('close-window-'+doc.id).click();
}));
assert.equal(application.windows().length,1);
await application.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:2});});console.log('PASS Electron open/Unicode, space and percent image paths/sandbox/edit/save/preview/close cancellation');
}finally{await application.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:2});}).catch(()=>{});await application.close();await fs.rm(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
