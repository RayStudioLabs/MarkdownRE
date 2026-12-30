const {_electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-paged-edit-'));
  const file = path.join(dir, 'working.md');
  const rows = Array.from({length:100000}, (_, i) =>
    i % 2 ? '' : 'Record-' + String(i + 1).padStart(6, '0') + ' 中文 😀 ' + 'paragraph '.repeat(4));
  rows[0] = '# First marker';
  rows[99999] = 'Last marker';
  const original = rows.join('\n');
  await fs.writeFile(file, original);
  const app = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [path.resolve(__dirname, '..')]),
      '--user-data-dir=' + path.join(dir, 'profile'), file,
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  const editor = page.locator('#editor');
  const command = process.platform === 'darwin' ? 'Meta' : 'Control';
  const ready = () => page.waitForSelector('#editor[data-source=disk][data-first-line]:not([aria-busy])');
  const layout = name => page.locator('button[data-layout=' + name + ']').click();
  const seen = text => page.waitForFunction(text => {
    const view = document.getElementById('editor').getBoundingClientRect();
    return [...document.querySelectorAll('#editor .view-line')].some(line => {
      const box = line.getBoundingClientRect();
      return box.top >= view.top - 1 && box.bottom <= view.bottom + 1 &&
        line.textContent.replace(/\u00a0/g, ' ').includes(text);
    });
  }, text);
  const readStats = () => app.evaluate(() => globalThis.reads.splice(0));
  const describe = () => editor.evaluate(el => ({
    ...el.dataset, busy:el.getAttribute('aria-busy'), focus:document.activeElement.className,
    error:document.querySelector('#source-message').textContent,
    gutter:[...el.querySelectorAll('.line-numbers')].map(n=>n.textContent).slice(0,4),
    rows:[...el.querySelectorAll('.view-line')].map(n=>n.textContent.slice(0,20)).filter(Boolean).slice(0,4),
    slider:el.querySelector('.scrollbar.vertical .slider')?.style.cssText
  }));
  const drag = async fraction => {
    const bar = editor.locator('.monaco-scrollable-element.editor-scrollable > .scrollbar.vertical').first();
    await bar.locator('.slider').hover();
    const track = await bar.boundingBox(), slider = await bar.locator('.slider').boundingBox();
    const x = slider.x + slider.width / 2;
    await page.mouse.move(x, slider.y + slider.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, track.y + slider.height / 2 + (track.height - slider.height) * fraction, {steps:6});
    await page.mouse.up();
  };
  const dragMiddle = async () => {
    await drag(.5);
    // The page metadata can change a frame before Monaco paints the rows.
    // Read the click position and gutter from the same rendered frame.
    const handle = await page.waitForFunction(() => {
      const el = document.getElementById('editor');
      const first = +el.dataset.firstLine;
      if (!(47500 < first && first < 51500) || el.hasAttribute('aria-busy')) return;
      const view = el.getBoundingClientRect();
      for (const line of el.querySelectorAll('.view-line')) {
        const record = line.textContent.match(/Record-(\d+)/)?.[1];
        if (!record || +record < first || +record >= first + 1024) continue;
        const box = line.getBoundingClientRect();
        if (box.top <= view.top + 50 || box.bottom >= view.bottom - 50) continue;
        const number = [...el.querySelectorAll('.line-numbers')].find(n =>
          Math.abs(n.getBoundingClientRect().top - box.top) < 2);
        if (number) return {record, number:number.textContent, x:box.left + 3, y:box.top + box.height/2};
      }
    });
    try { return await handle.jsonValue(); }
    finally { await handle.dispose(); }
  };
  const paste = text => page.evaluate(text => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  }, text);
  const locate = async needle => {
    await page.locator('#open-find').click();
    await page.locator('#find-query').fill(needle);
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '1 / 1');
    await seen(needle);
    await page.locator('#find-close').click();
    await ready();
  };
  const save = async expected => {
    await page.locator('#save-file').click();
    for (let i = 0; i < 200; i++) {
      if (await app.evaluate(({BaseWindow}) => {
        const doc = BaseWindow.getAllWindows().find(w => w.active).active;
        return !doc.saving && !doc.dirty;
      }) && (await fs.stat(file)).size === Buffer.byteLength(expected)) break;
      await page.waitForTimeout(60);
    }
    const bytes = await fs.readFile(file);
    assert.ok(bytes.equals(Buffer.from(expected)), 'saved bytes differ at ' +
      [...bytes.subarray(0, 32)].join(',') + ' size ' + bytes.length + ' wanted ' + Buffer.byteLength(expected));
  };
  const history = async action => {
    const current = await editor.getAttribute('data-version');
    await page.locator('#' + action).click();
    await page.waitForFunction(current => {
      const el = document.getElementById('editor');
      return el.dataset.version !== current && !el.hasAttribute('aria-busy');
    }, current);
  };
  try {
    await app.evaluate(({ipcMain, dialog}) => {
      globalThis.reads = [];
      globalThis.actions = [];
      dialog.showMessageBox = async (_, options) => ({response:options.buttons?.length === 3 ? 2 : 0});
      ipcMain.on('app-message', (_, message) => {
        if (message.type === 'readSource') globalThis.reads.push([message.start, message.length]);
        if (message.type === 'editSource') globalThis.actions.push([message.version, message.append.length]);
        if (message.type === 'changed' || message.type === 'openSource') globalThis.actions.push(['full']);
      });
    });
    await page.waitForSelector('#preview.paged h1');
    await layout('editor');
    await ready();
    await seen('First marker');
    assert.equal(+(await editor.getAttribute('data-lines')), 100000);
    assert.equal(await editor.getAttribute('data-first-line'), '1');
    await readStats();
    const candidate = await dragMiddle();
    const mid = Number(candidate.record) - 1;
    assert.equal(+candidate.number, mid + 1, 'global line number after dragging');
    await page.mouse.click(candidate.x, candidate.y);
    await page.keyboard.press('Home');
    await page.keyboard.insertText('中间·');
    await seen('中间·Record-' + candidate.record);
    rows[mid] = '中间·' + rows[mid];
    await drag(1);
    await seen('Last marker');
    await ready();
    const reads = await readStats();
    assert.ok(reads.length > 0 && reads.every(([,n]) => n <= 131072));
    assert.ok(+(await editor.getAttribute('data-model-units')) <= 131072);
    console.log('Scrollbar to row', mid + 1, 'and end, reads', reads.length, 'largest', Math.max(...reads.map(r => r[1])));
    await page.keyboard.press(command + '+End');
    await ready();
    await page.keyboard.insertText('·尾部');
    await seen('Last marker·尾部');
    rows[99999] += '·尾部';
    await page.keyboard.press(command + '+Home');
    await seen('First marker');
    await page.keyboard.insertText('开头·');
    await seen('开头·# First marker');
    rows[0] = '开头·' + rows[0];
    const modified = rows.join('\n');
    await save(modified);
    for (let i=0; i<3; i++) await history('undo');
    await save(original);
    for (let i=0; i<3; i++) await history('redo');
    await save(modified);
    await locate('中间·Record-' + candidate.record);
    await page.keyboard.insertText('替换 😀');
    await seen('替换 😀');
    const found = modified.replace('中间·Record-' + candidate.record, '替换 😀');
    await save(found);
    await editor.click({position:{x:110, y:24}});
    await page.keyboard.press(command + '+a');
    const beforeIndent = await editor.getAttribute('data-version');
    await page.keyboard.press('Tab');
    await page.waitForSelector('#source-limit:not([hidden])');
    assert.equal(await editor.getAttribute('data-version'), beforeIndent);
    await paste('全选替换\nComplete');
    await seen('Complete');
    await save('全选替换\nComplete');
    await history('undo');
    await save(found);
    await editor.click({position:{x:110, y:24}});
    await page.keyboard.press(command + '+a');
    await page.keyboard.press('Backspace');
    await page.waitForFunction(() => +document.querySelector('#editor').dataset.lines === 1);
    await save('');
    await history('undo');
    await save(found);
    await page.locator('#reload-file').click();
    await page.waitForFunction(() => !document.getElementById('app').inert);
    await ready();
    await locate('替换 😀');
    assert.equal(await editor.getAttribute('data-lines'), '100000');
    // Scrolling a caret off screen must not silently move edits to a window edge.
    await page.keyboard.press(command + '+Home');
    await seen('First marker');
    await dragMiddle();
    await page.keyboard.press('Delete');
    await seen('头·# First');
    await save(found.slice(1));
    await history('undo');
    await page.keyboard.press(command + '+End');
    await seen('Last marker');
    await dragMiddle();
    await page.keyboard.press('Backspace');
    await seen('Last marker·尾');
    await save(found.slice(0,-1));
    await history('undo');
    await seen('Last marker·尾部');
    await dragMiddle();
    await page.keyboard.insertText('连续AB');
    await seen('尾部连续AB');
    await save(found + '连续AB');
    await history('undo');
    await page.keyboard.press(command + '+Home');
    await seen('First marker');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press(command + '+Shift+End');
    await seen('Last marker');
    await page.keyboard.press('Shift+ArrowLeft');
    await paste('跨页选区');
    await save(found[0] + '跨页选区' + found.at(-1));
    await history('undo');
    await save(found);
    await locate('替换 😀');
    const actions = await app.evaluate(() => globalThis.actions);
    assert.ok(actions.every(([version,size]) => Number.isInteger(version) && size < 100), JSON.stringify(actions));
    await layout('horizontal');
    const previewText = text => page.waitForFunction(text => {
      const el = document.getElementById('preview');
      return el.classList.contains('paged') && !el.hasAttribute('aria-busy') && el.textContent.includes(text);
    }, text);
    await previewText('替换 😀');
    await readStats();
    await editor.locator('.native-edit-context,textarea.inputarea').first().focus();
    await page.keyboard.insertText('分栏改动');
    await previewText('分栏改动');
    const localReads = await readStats();
    const units = localReads.reduce((n, [,size]) => n+size,0);
    console.log('Split view edit, total units read', units, 'of', found.length);
    assert.ok(units > 0 && units < found.length / 5, JSON.stringify(localReads.slice(0,10)));
    await layout('editor');
    await history('undo');
    await save(found);
    await locate('替换 😀');
    // Force a cache error in the synthetic document only, then retry the same
    // version. The toolbar must never allow saving an old confirmed prefix.
    await app.evaluate(({BaseWindow}) => {
      const source = BaseWindow.getAllWindows().find(w=>w.active).active.source;
      const original = source.edit;
      source.edit = async function() {
        this.edit = original;
        throw new Error('Injected write failure');
      };
    });
    await paste('应保留');
    await page.waitForSelector('#source-failure:not([hidden])');
    assert.ok(await page.locator('#save-file').isDisabled());
    assert.ok((await fs.readFile(file,'utf8')) === found);
    await page.locator('#source-retry').click();
    await page.locator('#source-failure').waitFor({state:'hidden'});
    await ready();
    await save(found.replace('替换 😀', '应保留'));
    await history('undo');
    await save(found);

    const reload = async text => {
      await fs.writeFile(file, text);
      await page.locator('#reload-file').click();
      await page.waitForFunction(() => !document.getElementById('app').inert);
      await ready();
    };
    const manyShort = '字\n'.repeat(90000) + 'Short end';
    await reload(manyShort);
    assert.equal(await editor.getAttribute('data-lines'), '90001');
    assert.ok(+(await editor.getAttribute('data-model-units')) < 5000);
    await editor.click({position:{x:110, y:24}});
    await page.keyboard.press(command + '+End');
    await seen('Short end');
    await page.keyboard.insertText('·已改');
    await save(manyShort + '·已改');
    const giant = 'Top' + 'a'.repeat(1020) + '😀'.repeat(300000) + 'bottom';
    await reload(giant);
    await seen('Top');
    assert.equal(await editor.getAttribute('data-lines'), '1');
    assert.ok(+(await editor.getAttribute('data-model-units')) <= 131072);
    await editor.click({position:{x:110, y:24}});
    await page.keyboard.press(command + '+End');
    await seen('bottom');
    await page.keyboard.insertText('一二三😀');
    await save(giant + '一二三😀');
    await locate('Top');
    await page.keyboard.insertText('开头123');
    await save('开头123' + giant.slice(3) + '一二三😀');
    await editor.click({position:{x:110, y:24}});
    await page.keyboard.press(command + '+a');
    await page.keyboard.insertText('全选后输入😀');
    await save('全选后输入😀');
    const fence = '~~~js\n' + 'body\n'.repeat(4000) + '# code inside\n' + 'code\n'.repeat(4000) + '~~~\n# live heading';
    await reload(fence);
    await locate('code inside');
    const heading = page.locator('[data-markdown=h1]');
    await page.waitForFunction(() => document.querySelector('[data-markdown=codeblock]').getAttribute('aria-pressed') === 'true');
    assert.ok(await heading.isDisabled());
    await locate('live heading');
    await page.waitForFunction(() => document.querySelector('[data-markdown=h1]').getAttribute('aria-pressed') === 'true');
    assert.ok(await heading.isEnabled());
    await heading.click();
    await save(fence.replace('# live heading','live heading'));
    await history('undo');
    await save(fence);
    console.log('PASS fenced block crossing eight editing windows, toolbar state inside and outside the block');
    const reloadSmall = async text => {
      await fs.writeFile(file, text);
      await page.locator('#reload-file').click();
      await page.waitForFunction(() => !document.getElementById('app').inert);
      await page.waitForSelector('#editor:not([data-source]) .monaco-editor .view-line');
    };
    const small = 'ABC\n'.repeat(2998) + 'Final';
    await reloadSmall(small);
    await editor.click({position:{x:110, y:8}});
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await ready();
    await page.waitForFunction(() => +document.getElementById('editor').dataset.modelUnits < 5000);
    await save('\n' + small);
    await history('undo');
    await save(small);

    await reloadSmall('one\ntwo');
    const clickLineStart = async value => {
      const box = await editor.locator('.view-line').filter({hasText:value}).first().boundingBox();
      await page.mouse.click(box.x+1,box.y+box.height/2);
    };
    await clickLineStart('one');
    await page.keyboard.down('Alt');
    await clickLineStart('two');
    await page.keyboard.up('Alt');
    const multiple = '多光标😀\n'.repeat(24000);
    await paste(multiple);
    await ready();
    await save(multiple+'one\n'+multiple+'two');
    await history('undo');
    await save('one\ntwo');

    const beforeReplace = 'xy\n'.repeat(1200);
    const afterReplace = '长文本'.repeat(60);
    await reloadSmall(beforeReplace);
    await page.locator('#open-find').click();
    await page.locator('#find-query').fill('xy');
    await page.waitForFunction(() => document.getElementById('find-count').textContent === '1 / 1200');
    if (await page.locator('#replace-value').isHidden()) await page.locator('#toggle-replace').click();
    await page.locator('#replace-value').fill(afterReplace);
    await app.evaluate(() => { globalThis.actions = []; });
    await page.locator('#replace-all').click();
    await ready();
    await page.waitForFunction(() => +document.getElementById('editor').dataset.modelUnits <= 131072);
    await page.locator('#find-close').click();
    await save((afterReplace + '\n').repeat(1200));
    const growing = await app.evaluate(() => globalThis.actions);
    assert.ok(growing.every(([version, size]) => Number.isInteger(version) && size === 0),
      'Replace all must switch to streaming before building a large Monaco edit');
    await history('undo');
    await save(beforeReplace);

    assert.deepEqual(errors, []);
    console.log('PASS entering paged mode via ordinary input, multi-cursor paste, bulk replace, single undo');
    console.log('PASS retry, sub-MiB short lines, megabyte single line, surrogate-safe input, select all and type');
    console.log('PASS global row numbers, scrollbar drag, middle/start/end edits, undo/redo, selection, replacement, full save and reload');
  } catch (error) {
    console.error(errors, await describe().catch(()=>'no editor'), await app.evaluate(() => globalThis.actions));
    if (process.env.MARKDOWNRE_TEST_SCREENSHOT) await page.screenshot({path:process.env.MARKDOWNRE_TEST_SCREENSHOT});
    throw error;
  } finally {
    await app.evaluate(({dialog}) => { dialog.showMessageBox = async () => ({response:2}); }).catch(()=>{});
    await app.close();
    await fs.rm(dir,{recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode=1; });
