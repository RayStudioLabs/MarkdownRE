const {_electron} = require('playwright');
const {PDFDocument} = require('pdf-lib');
const {spawnSync} = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-test-pdf-batches-'));
  const file = path.join(dir, 'long.md'), pdf = path.join(dir, 'long.pdf');
  const labels = Array.from({length:820}, (_, i) => 'BatchRow' + String(i + 1).padStart(4, '0'));
  const paragraphs = values => values.map(label => label + ' **text**\n\n').join('');
  const table = '| ColumnA | ColumnB |\n|---|---|\n' + labels.slice(640).map(label => '| ' + label + ' | Data |\n').join('');
  // Exceed the disk-cache threshold with sparse input, keeping the printable
  // pages small enough to inspect every marker in a real Chromium export.
  await fs.writeFile(file, paragraphs(labels.slice(0, 320)) + '           \n'.repeat(90000) +
    paragraphs(labels.slice(320, 640)) + table);
  const app = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [path.resolve(__dirname, '..')]),
      '--user-data-dir=' + path.join(dir, 'profile'), file,
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox', '--disable-gpu'] : [])]
  });
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.waitForSelector('#preview.paged [data-source-line]');
    await app.evaluate(({dialog, Menu, BaseWindow}, filePath) => {
      const win = BaseWindow.getAllWindows().find(w => w.active);
      const contents = win.active.view.webContents;
      const print = contents.printToPDF.bind(contents);
      const stats = globalThis.pdfStats = {batches:[], errors:[]};
      contents.printToPDF = async options => {
        const batch = await contents.executeJavaScript(
          '(() => {const preview = document.querySelector("#pdf-export-root #preview");' +
          'return {roots:document.querySelectorAll("#pdf-export-root").length,' +
          'labels:preview.textContent.match(/BatchRow[0-9]{4}/g) || [],' +
          'elements:preview.querySelectorAll("*").length}})()');
        const bytes = await print(options);
        stats.batches.push({...batch, bytes:bytes.length});
        return bytes;
      };
      dialog.showSaveDialog = async () => ({canceled:false, filePath});
      dialog.showMessageBox = async (_, options) => {
        stats.errors.push(options.message);
        return {response:0};
      };
      win.focus();
      Menu.getApplicationMenu().getMenuItemById('file').submenu.getMenuItemById('exportPdf').click();
    }, pdf);
    for (let i = 0; i < 1200; i++) {
      if (await app.evaluate(({BaseWindow}) => {
        const stats = globalThis.pdfStats;
        return stats.errors.length || (stats.batches.length && !BaseWindow.getAllWindows().find(w => w.active).active.exportingPDF);
      })) break;
      await page.waitForTimeout(100);
    }
    const {errors:dialogs, batches} = await app.evaluate(() => globalThis.pdfStats);
    assert.deepEqual(dialogs, []);
    assert.deepEqual(errors, []);
    assert.ok(batches.length >= 3, 'Expected several native print jobs');
    assert.ok(batches.every(b => b.roots === 1 && b.labels.length && b.labels.length < 500 && b.elements < 2000),
      'An empty or unbounded print DOM was mounted');
    assert.deepEqual(batches.flatMap(b => b.labels), labels);
    assert.equal(await page.locator('#pdf-export-root').count(), 0);
    assert.equal(await page.locator('#preview').count(), 1);
    const bytes = await fs.readFile(pdf);
    const doc = await PDFDocument.load(bytes, {throwOnInvalidObject:true});
    assert.ok(doc.getPageCount() >= batches.length);
    assert.ok(batches.every(b => b.bytes < bytes.length));
    const parsed = spawnSync('pdftotext', ['-layout', pdf, '-'], {encoding:'utf8'});
    if (!parsed.error) {
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.deepEqual(parsed.stdout.match(/BatchRow[0-9]{4}/g), labels, 'Missing or duplicated printed text');
      for (const text of parsed.stdout.split('\f').filter(p => p.includes('Data')))
        assert.ok(text.includes('ColumnA') && text.includes('ColumnB'), 'Missing repeated table header');
    } else if (parsed.error.code !== 'ENOENT') throw parsed.error;
    console.log('PASS: disk-backed PDF export', {batches:batches.length, pages:doc.getPageCount(),
      maxElements:Math.max(...batches.map(b => b.elements)), maxBatchBytes:Math.max(...batches.map(b => b.bytes)),
      bytes:bytes.length, checkedText:!parsed.error});
  } finally {
    await app.close();
    await fs.rm(dir, {recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
