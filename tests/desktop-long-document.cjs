const { _electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function fixture() {
  const text = Array.from({length:100000}, (_, i) => {
    if (i === 0) return '# First page';
    if (i === 50000) return '## Middle landmark';
    if (i === 99999) return '## Last page';
    if (i % 10 === 0) return '- **记录 ' + i + '** ' + 'long text '.repeat(8);
    if (i % 2) return '';
    return '第 ' + i + ' 行，中文、emoji 😀 和 "a_b_c"。This is a paragraph with a [link](https://example.org/).';
  });
  return text.join('\n');
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-long-'));
  const file = path.join(dir, 'long.md');
  const text = fixture();
  await fs.writeFile(file, '');
  const application = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [root]), '--user-data-dir=' + path.join(dir, 'profile'), file,
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox', '--disable-gpu'] : [])]
  });
  const errors = [];
  const page = await application.firstWindow();
  try {
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message));
    await application.evaluate(({dialog, ipcMain}) => {
      dialog.showMessageBox = async () => ({response:2});
      globalThis.edits = [];
      globalThis.stages = [];
      ipcMain.on('app-message', (_event, message) => {
        if (message.type === 'stageSource') globalThis.stages.push([message.offset, message.text.length]);
        if (message.type === 'editSource' && !message.promote) {
          globalThis.edits.push([message.stagedLength ?? null, message.append.length]);
        }
        if (message.type === 'changed') globalThis.edits.push([message.text?.length ?? null, message.changes?.[0]?.text.length ?? null]);
      });
    });
    const layout = name => page.locator('button[data-layout="' + name + '"]').click();
    const preview = page.locator('#preview');
    const ready = () => page.waitForFunction(() => {
      const el = document.querySelector('#preview');
      return el.classList.contains('paged') && !el.hasAttribute('aria-busy') && el.querySelector('[data-source-line]');
    });
    const waitText = value => page.waitForFunction(value => document.querySelector('#preview').textContent.includes(value), value);
    const scroll = fraction => preview.evaluate((el, n) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * n; }, fraction);
    const memory = () => application.evaluate(({app}) =>
      app.getAppMetrics().filter(p => p.type === 'Tab').map(p => Math.round(p.memory.workingSetSize / 1024)));
    await layout('editor');
    await page.locator('.monaco-editor .view-lines').click({position:{x:12, y:8}});
    const before = await memory();
    const ms = await page.evaluate(async value => {
      // This uses Monaco's paste listener and never reads/writes the OS clipboard.
      const data = new DataTransfer();
      data.setData('text/plain', value);
      const start = performance.now();
      const paste = new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true});
      document.activeElement.dispatchEvent(paste);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return Math.round(performance.now() - start);
    }, text);
    await page.locator('#large-document').waitFor();
    const bounded = () => page.waitForFunction(() => {
      const el = document.getElementById('editor');
      return el.dataset.source === 'disk' && +el.dataset.lines === 100000 && +el.dataset.modelUnits <= 131072 && !el.hasAttribute('aria-busy');
    });
    await bounded();
    assert.equal(await preview.locator('*').count(), 0);
    await page.locator('#undo').click();
    await page.locator('#large-document').waitFor({state:'hidden'});
    await page.locator('#redo').click();
    await page.locator('#large-document').waitFor();
    await bounded();
    // An IME may emit several edits before the next view update. Test both
    // combined text input and subsequent line changes before saving.
    await page.keyboard.insertText('Burst中文😀');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('Line2');
    await page.keyboard.insertText('!');
    await page.locator('#save-file').click();
    const expected = text + 'Burst中文😀\nLine2!';
    const bytes = Buffer.byteLength(expected);
    for (let i = 0; i < 150 && (await fs.stat(file)).size !== bytes; i++) await page.waitForTimeout(100);
    assert.equal((await fs.stat(file)).size, bytes, 'immediate save must include the last edit');
    assert.ok((await fs.readFile(file, 'utf8')) === expected, 'saved contents changed');
    const edits = await application.evaluate(() => globalThis.edits);
    const stages = await application.evaluate(() => globalThis.stages);
    let units = 0;
    for (const [offset, count] of stages) {
      assert.equal(offset, units);
      assert.ok(count > 0 && count <= 65536);
      units += count;
    }
    assert.equal(units, text.length);
    assert.deepEqual(edits.slice(0,3), [[text.length,0], [null,0], [null,0]], 'single staged paste and metadata-only undo/redo');
    assert.ok(edits.slice(1).every(([full]) => full === null), 'queued changes should not trigger full resynchronization ' + JSON.stringify(edits));
    assert.deepEqual(edits.at(-1), [null, 1], 'typing should transfer one character, not the whole document');
    console.log('Paste to two animation frames', {lines:100000, bytes, ms, chunks:stages.length, rendererMiB:await memory(), before});

    await layout('horizontal');
    await ready();
    await waitText('Line2!');
    await layout('preview');
    await scroll(0);
    await waitText('First page');
    await page.locator('#outline-toggle').click();
    await page.locator('.outline-entry').filter({hasText:'Middle landmark'}).click();
    await waitText('Middle landmark');
    await page.locator('#outline-close').click();
    await page.locator('#open-find').click();
    await page.locator('#find-query').fill('Line2!');
    await waitText('Line2!');
    await page.waitForFunction(() => CSS.highlights.get('markdownre-find')?.values().next().value?.toString() === 'Line2!');
    await page.locator('#find-close').click();
    for (const fraction of [0, .3, .7, .4, 1]) await scroll(fraction);
    await waitText('Line2!');
    assert.ok(await preview.locator('.preview-page').count() < 10);
    assert.ok(await preview.locator('*').count() < 3000, 'preview DOM must stay bounded');
    const stats = await preview.evaluate(el => ({blocks:el.querySelectorAll('[data-source-line]').length,
      pages:el.querySelectorAll('.preview-page').length, elements:el.querySelectorAll('*').length}));
    console.log('Paged preview', {...stats, rendererMiB:await memory()});
    await fs.writeFile(file, '# New title\n\n' + expected);
    await page.locator('#reload-file').click();
    await page.waitForFunction(() => !document.getElementById('app').inert);
    await scroll(0);
    await waitText('New title');
    await scroll(1);
    await waitText('Line2!');
    // The last pages render much taller than their initial height estimates.
    // Reaching the bottom must reveal the final heading even after measurement.
    const dense = Array.from({length:6400}, (_, i) => '# Heading ' + String(i).padStart(4, '0')).join('\n');
    await fs.writeFile(file, dense);
    await page.locator('#reload-file').click();
    await page.waitForFunction(() => !document.getElementById('app').inert);
    await scroll(0);
    await waitText('Heading 0000');
    await page.locator('#outline-toggle').click();
    await page.waitForSelector('#outline-list.paged .outline-entry');
    assert.ok(await page.locator('#outline-list .outline-entry').count() < 100);
    await page.locator('#outline-list').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.locator('#outline-list .outline-entry[data-index="6399"]').waitFor();
    await page.locator('#outline-close').click();
    await scroll(1);
    await page.waitForFunction(() => {
      const el = document.querySelector('#preview');
      const target = [...el.querySelectorAll('h1')].find(n => n.textContent === 'Heading 6399');
      return target && target.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1 &&
        Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) <= 1;
    });
    const print = '# Print start\n\n' + '\n'.repeat(1600) + '## Print between\n\n' + '\n'.repeat(1600) + '# Print end';
    await fs.writeFile(file, print);
    await page.locator('#reload-file').click();
    await page.waitForFunction(() => !document.getElementById('app').inert);
    await scroll(0);
    await waitText('Print start');
    assert.ok(!(await preview.innerText()).includes('Print end'));
    const headings = await page.evaluate(async () => {
      const result = [];
      await window.beginPDFExport();
      try {
        for (;;) {
          const {done, html} = await window.nextPDFExport();
          if (done) break;
          if (html.includes('class="preview-page"')) throw new Error('Printed virtual preview');
          result.push(...html.match(/Print (start|between|end)/g) || []);
        }
        return result;
      } finally { await window.finishPDFExport(); }
    });
    assert.deepEqual(headings, ['Print start', 'Print between', 'Print end']);
    console.log('PASS virtual outline, dense final page, complete export beyond the viewport');
    await fs.writeFile(file, '# Small again');
    await page.locator('#reload-file').click();
    await waitText('Small again');
    assert.equal(await preview.locator('.preview-page').count(), 0);
    assert.ok(await page.locator('#large-document').isHidden());
    assert.deepEqual(errors, []);
    console.log('PASS long-document paste, undo/redo, deltas, immediate save, preview, navigation, find and reload');
  } catch (error) {
    console.error(errors, await page.evaluate(() => {
      const el = document.getElementById('preview');
      return {editor:{...document.querySelector('#editor').dataset}, failure:document.getElementById('source-message').textContent, layout:document.getElementById('workspace').dataset.layout, focus:document.activeElement.className,
        busy:el.getAttribute('aria-busy'), preview:el.textContent.slice(0, 120), tail:el.textContent.slice(-120),
        position:[el.scrollTop, el.scrollHeight], pages:[...el.querySelectorAll('[data-page]')].map(p => p.dataset.page)};
    }).catch(() => 'renderer unavailable'));
    throw error;
  } finally {
    await application.evaluate(({dialog}) => {dialog.showMessageBox = async () => ({response:2});}).catch(() => {});
    await application.close();
    await fs.rm(dir, {recursive:true, force:true});
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
