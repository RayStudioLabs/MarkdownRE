const {_electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// Isolated document and synthetic ClipboardEvents only. Hold an actual disk
// acknowledgement to expose races that are rare with a fast local SSD.
(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-paste-'));
  const file = path.join(dir, 'working.md');
  const original = '中文😀-original';
  const raw = 'x'.repeat(65535) + '\r\n' + 'y'.repeat(65533) + '😀\r' + '行😀\n'.repeat(90000);
  const normalized = raw.replace(/\r\n?/g,'\n');
  await fs.writeFile(file,original);
  const app = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [path.resolve(__dirname,'..')]),
      '--user-data-dir=' + path.join(dir,'profile'), file,
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  const problems = [];
  page.on('pageerror',error => problems.push(error.message));
  const ready = () => page.waitForSelector('#editor[data-source=disk]:not([aria-busy])');
  const focus = () => page.locator('#editor .native-edit-context, #editor textarea.inputarea').first().focus();
  async function waitSaved(expected) {
    for (let i = 0; i < 200; i++) {
      if ((await fs.stat(file)).size === Buffer.byteLength(expected) && (await fs.readFile(file, 'utf8')) === expected) {
        await ready();
        return;
      }
      await page.waitForTimeout(50);
    }
    const saved = await fs.readFile(file,'utf8');
    throw new Error('Unexpected save ' + JSON.stringify([saved.length, saved.slice(0,24), saved.slice(-28)]));
  }
  const paste = (value, extras) => page.evaluate(({value,extras}) => {
    const target = document.activeElement;
    function insert(text) {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain',text);
      target.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    }
    insert(value);
    if (extras) {
      insert('第二次😀');
      target.dispatchEvent(new KeyboardEvent('keydown',{key:'!', bubbles:true, cancelable:true}));
    }
    document.getElementById('save-file').click();
  },{value,extras});
  try {
    await app.evaluate(({BaseWindow,dialog,ipcMain}) => {
      const doc = BaseWindow.getAllWindows().find(w=>w.active).active;
      dialog.showMessageBox = async () => ({response:2});
      const stage = doc.stageSource.bind(doc);
      const stats = globalThis.transfer = {packets:0, accepted:0, max:0, saves:0, fail:true, hold:false, normal:0};
      doc.stageSource = async packet => {
        stats.packets++;
        stats.max = Math.max(packet.text.length,stats.max);
        if (stats.fail && packet.offset > 0) {
          stats.fail = false;
          throw new Error('Synthetic out-of-space error');
        }
        if (stats.hold) {
          stats.hold = false;
          await new Promise(resolve => { globalThis.resumePaste = resolve; });
        }
        await stage(packet);
        stats.accepted++;
      };
      ipcMain.on('app-message', (_,m) => {
        if (m.type === 'saveDocument') stats.saves++;
        if (m.type === 'editSource') stats.normal = Math.max(stats.normal,m.append.length);
      });
    });
    await page.locator('button[data-layout=editor]').click();
    await focus();
    await paste(raw);
    await page.locator('#paste-error').waitFor();
    await ready();
    const failed = await app.evaluate(async ({BaseWindow}) => {
      const doc = BaseWindow.getAllWindows().find(w=>w.active).active;
      await doc.settled();
      return [doc.dirty,await doc.source.text(),globalThis.transfer.saves];
    });
    assert.deepEqual(failed,[false,original,0]);
    assert.equal(await fs.readFile(file,'utf8'),original);

    await app.evaluate(() => { globalThis.transfer.hold = true; });
    await focus();
    await paste(raw,true);
    await page.locator('#paste-progress').waitFor();
    const held = await app.evaluate(() => globalThis.transfer);
    assert.equal(held.packets,3,'only one page may be waiting for acknowledgement');
    assert.equal(held.saves,0,'immediate save must wait for the last packet');
    assert.equal(await fs.readFile(file,'utf8'),original);
    await app.evaluate(() => globalThis.resumePaste());
    await waitSaved(normalized+'第二次😀!'+original);
    const stats = await app.evaluate(() => globalThis.transfer);
    assert.ok(stats.packets > 5 && stats.max <= 65536 && stats.normal <= 1);
    assert.equal(stats.saves,1);
    for (const expected of [normalized+'第二次😀'+original, normalized+original, original]) {
      await page.locator('#undo').click();
      await ready();
      await page.locator('#save-file').click();
      await waitSaved(expected);
    }
    // Start with a non-empty selection in the previous window, then undo
    // and paste again in the same turn. Its caret belongs to the new view.
    await focus();
    await page.evaluate(value => {
      const target = document.activeElement;
      const insert = text => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain',text);
        target.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
      };
      insert(value);
      target.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));
      insert('撤销后');
      document.getElementById('save-file').click();
    },raw);
    await waitSaved('撤销后'+original);
    assert.deepEqual(problems,[]);
    console.log('PASS rollback, bounded paste, repeated paste, immediate typing/save and undo', stats);
  } finally {
    await app.evaluate(() => globalThis.resumePaste?.()).catch(()=>{});
    await app.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
