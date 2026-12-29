const {_electron} = require('playwright');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-disk-'));
  const file = path.join(dir, 'long.md'), copy = path.join(dir, 'copy.md');
  // Split a search match across two 256 Ki-unit reads, and preserve UTF-16BE.
  const row = '中文 😀 Markdown paragraph.\n\n';
  const gap = n => row.repeat(Math.floor(n / row.length)).padEnd(n, ' ');
  // A literal U+FEFF after the file BOM is part of the editor text.
  const start = '\uFEFF\n# Start\n\n';
  const text = start + gap(262144 - start.length - 5) + '\n\n# BoundaryTitle\n\n' +
    '## Further\n\n' + 'long text and more words\n\n'.repeat(30000) + '## End';
  assert.equal(text.indexOf('BoundaryTitle'), 262143);
  const encoded = t => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(t.replaceAll('\n', '\r\n'), 'utf16le').swap16()]);
  const bytes = encoded(text);
  const deepStart = '>'.repeat(6000) + ' <img src="invalid">\n' + '\n'.repeat(80);
  await fs.writeFile(file, encoded(deepStart + text));
  const app = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [path.resolve(__dirname, '..')]),
      '--user-data-dir=' + path.join(dir, 'profile'), file,
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    page.setDefaultTimeout(20000);
    await app.evaluate(({dialog, ipcMain}, copy) => {
      globalThis.readSizes = [];
      globalThis.opened = 0;
      ipcMain.on('app-message', (_evt, msg) => {
        if (msg.type === 'readSource') globalThis.readSizes.push(msg.length);
        if (msg.type === 'openSource') globalThis.opened++;
      });
      dialog.showSaveDialog = async () => ({canceled:false, filePath:copy});
      dialog.showMessageBox = async () => ({response:2});
    }, copy);
    const waitVisible = expected => page.waitForFunction(expected => {
      const el = document.querySelector('#preview');
      const view = el.getBoundingClientRect();
      const target = [...el.querySelectorAll('h1,h2')].find(n => n.textContent === expected);
      if (!target) return false;
      const box = target.getBoundingClientRect();
      return box.bottom <= view.bottom + 1 && box.top >= view.top - 1;
    }, expected);
    await page.waitForSelector('#preview.paged .preview-literal');
    assert.equal(await page.locator('#preview img').count(), 0);
    const disk = await page.locator('#preview').getAttribute('data-source') === 'disk';
    if (process.platform !== 'win32') assert.ok(disk);
    const sourceID = () => app.evaluate(({BaseWindow}) => BaseWindow.getAllWindows().find(w => w.active).active.source?.id);
    const original = await sourceID();
    await fs.writeFile(file, bytes);
    await page.locator('#reload-file').click();
    await page.waitForFunction(() => !document.getElementById('app').inert);
    await page.waitForSelector('#preview.paged h1');
    await waitVisible('Start');
    if (disk) {
      assert.ok(await sourceID());
      assert.notEqual(await sourceID(), original, 'refresh should replace the snapshot without opening the editor');
    }
    // External changes must not replace the open snapshot under the reader.
    await fs.writeFile(file, '# External edit');
    await page.locator('#preview').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await waitVisible('End');
    await page.locator('#open-find').click();
    await page.locator('#find-query').fill('BoundaryTitle');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '1 / 1');
    await waitVisible('BoundaryTitle');
    await page.locator('#find-close').click();
    const diskStats = await app.evaluate(({BaseWindow}) => {
      const doc = BaseWindow.getAllWindows().find(w => w.active).active;
      return {reads:globalThis.readSizes, opened:globalThis.opened, disk:!!doc.source, inMemory:typeof doc.text === 'string'};
    });
    assert.equal(diskStats.disk, disk);
    assert.equal(diskStats.inMemory, !disk);
    assert.equal(diskStats.opened, 0);
    if (disk) assert.ok(diskStats.reads.length && Math.max(...diskStats.reads) <= 262144);
    await app.evaluate(({Menu, BaseWindow}) => {
      BaseWindow.getAllWindows()[0].focus();
      Menu.getApplicationMenu().getMenuItemById('saveAs').click();
    });
    const waitFile = async expected => {
      for (let i=0; i<150; i++) {
        if (await fs.stat(copy).then(s=>s.size === expected.length, ()=>false)) break;
        await page.waitForTimeout(100);
      }
      assert.ok((await fs.readFile(copy)).equals(expected), 'UTF-16BE, BOM, CRLF or text lost');
    };
    await waitFile(bytes);
    await page.locator('button[data-layout=horizontal]').click();
    await page.waitForSelector('.monaco-editor .view-lines');
    await page.waitForSelector('#editor[data-source="disk"]:not([aria-busy])');
    assert.ok(await page.locator('#editor').evaluate(el => +el.dataset.modelUnits <= 131072 && +el.dataset.lines > 60000));
    assert.equal(await page.locator('#preview').getAttribute('data-source'), 'disk');
    assert.equal(await app.evaluate(() => globalThis.opened), 0);
    await page.locator('#open-find').click();
    await page.locator('#find-query').fill('BoundaryTitle');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '1 / 1');
    await page.locator('#toggle-replace').click();
    await page.locator('#replace-value').fill('NewHeading');
    await page.locator('#replace-one').click();
    await page.locator('#find-close').click();
    await page.locator('#save-file').click();
    await waitFile(encoded(text.replace('BoundaryTitle', 'NewHeading')));
    await waitVisible('NewHeading');
    assert.equal(await fs.readFile(file, 'utf8'), '# External edit');
    assert.deepEqual(errors, []);
    console.log('PASS preview reload, deep nesting, cross-read find, immutable snapshot, UTF-16BE Save As, edit transition and incremental preview', {
      disk, reads:diskStats.reads.length, maxUnits:Math.max(0, ...diskStats.reads)
    });
  } catch (error) {
    console.error(errors, await page.evaluate(() => {
      const el = document.getElementById('preview');
      return {source:el.dataset.source, layout:document.getElementById('workspace').dataset.layout, busy:el.getAttribute('aria-busy'),
        count:document.getElementById('find-count').textContent, text:el.textContent.slice(0, 100), scroll:[el.scrollTop, el.scrollHeight],
        headings:[...el.querySelectorAll('h1,h2')].map(node => [node.textContent, node.getBoundingClientRect().top])};
    }).catch(() => 'unavailable'));
    throw error;
  } finally {
    await app.evaluate(({dialog}) => {dialog.showMessageBox = async () => ({response:2});}).catch(() => {});
    await app.close();
    await fs.rm(dir, {recursive:true, force:true});
  }
})().catch(error => {console.error(error); process.exitCode=1;});
