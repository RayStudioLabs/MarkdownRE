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
  const stress = process.env.MARKDOWNRE_PDF_STRESS === '1';
  const labels = Array.from({length:stress ? 90000 : 820}, (_, i) => 'BatchRow' + String(i + 1).padStart(5, '0'));
  const paragraphs = values => values.map(label => label + ' **text**\n\n').join('');
  if (stress) {
    // Every source line must survive printing in order. Only the test driver
    // constructs the reference list. The app records per-batch counters.
    await fs.writeFile(file, labels.join('\n'));
  } else {
    const table = '| ColumnA | ColumnB |\n|---|---|\n' + labels.slice(640).map(label => '| ' + label + ' | Data |\n').join('');
    // Force disk mode and a definition read far from the referring page.
    await fs.writeFile(file, '[' + labels[0] + '][far]\n\n' + paragraphs(labels.slice(1, 320)) + '           \n'.repeat(90000) +
      paragraphs(labels.slice(320, 640)) + table + '\n[far]: https://example.test/linked\n');
  }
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
      const stats = globalThis.pdfStats = {batches:[], errors:[], rows:0};
      contents.printToPDF = async options => {
        const batch = await contents.executeJavaScript(
          '(() => {const preview = document.querySelector("#pdf-export-root #preview");' +
          'return {roots:document.querySelectorAll("#pdf-export-root").length,' +
          'links:preview.querySelectorAll("a[href]").length,' +
          'labels:preview.textContent.match(/BatchRow[0-9]{5}/g) || [],' +
          'elements:preview.querySelectorAll("*").length}})()');
        for (const label of batch.labels) {
          if (Number(label.slice(8)) !== ++stats.rows) throw new Error('Incorrect row ' + stats.rows + ' in print DOM');
        }
        batch.rows = batch.labels.length;
        delete batch.labels;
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
    for (let i = 0; i < (stress ? 9000 : 1200); i++) {
      if (await app.evaluate(({BaseWindow}) => {
        const stats = globalThis.pdfStats;
        return stats.errors.length || (stats.batches.length && !BaseWindow.getAllWindows().find(w => w.active).active.exportingPDF);
      })) break;
      await page.waitForTimeout(100);
    }
    const {errors:dialogs, batches, rows} = await app.evaluate(() => globalThis.pdfStats);
    assert.deepEqual(dialogs, []);
    assert.deepEqual(errors, []);
    assert.ok(batches.length >= 3, 'Expected several native print jobs');
    assert.ok(batches.every(b => b.roots === 1 && b.rows && b.rows <= 432 && b.elements < 2000),
      'An empty or unbounded print DOM was mounted');
    assert.equal(rows, labels.length);
    if (!stress) assert.equal(batches[0].links, 1);
    assert.equal(await page.locator('#pdf-export-root').count(), 0);
    assert.equal(await page.locator('#preview').count(), 1);
    const {size} = await fs.stat(pdf);
    let pages;
    if (stress) {
      const info = spawnSync('pdfinfo', [pdf], {encoding:'utf8'});
      assert.equal(info.status, 0, info.error?.message ?? info.stderr);
      pages = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1]);
    } else {
      const doc = await PDFDocument.load(await fs.readFile(pdf), {throwOnInvalidObject:true});
      pages = doc.getPageCount();
    }
    assert.ok(pages >= batches.length);
    assert.ok(batches.every(b => b.bytes < size));
    const parsed = spawnSync('pdftotext', ['-layout', pdf, '-'], {encoding:'utf8', maxBuffer:8 * 1024 * 1024});
    if (!parsed.error) {
      assert.equal(parsed.status, 0, parsed.stderr);
      let checked = 0;
      for (const [actual] of parsed.stdout.matchAll(/BatchRow[0-9]{5}/g)) {
        assert.equal(actual, labels[checked], 'Missing or duplicated printed text at ' + (checked + 1));
        checked++;
      }
      assert.equal(checked, labels.length);
      for (const text of parsed.stdout.split('\f').filter(p => p.includes('Data')))
        assert.ok(text.includes('ColumnA') && text.includes('ColumnB'), 'Missing repeated table header');
    } else if (stress || parsed.error.code !== 'ENOENT') throw parsed.error;
    console.log('PASS: disk-backed PDF export', {rows, batches:batches.length, pages, maxRows:Math.max(...batches.map(b => b.rows)),
      maxElements:Math.max(...batches.map(b => b.elements)), maxBatchBytes:Math.max(...batches.map(b => b.bytes)),
      bytes:size, checkedText:!parsed.error});
  } finally {
    await app.close();
    await fs.rm(dir, {recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
