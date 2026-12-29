const {_electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const root = path.resolve(__dirname, '..');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-long-find-'));
  const file = path.join(dir, 'long-search.md');
  const original = '# Header\n\n' + ('x9 '.repeat(10) + '\n').repeat(100000) + '\n# Tail';
  await fs.writeFile(file, original);
  const app = await _electron.launch({
    executablePath:process.env.ELECTRON_TEST_BINARY || require('electron'),
    args:[...(process.env.ELECTRON_TEST_PACKAGED ? [] : [root]), '--user-data-dir=' + path.join(dir, 'profile'), file,
      ...(process.env.ELECTRON_TEST_CONTAINER ? ['--no-sandbox','--disable-gpu'] : [])]
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    page.setDefaultTimeout(20000);
    await app.evaluate(({dialog, ipcMain}) => {
      dialog.showMessageBox = async () => ({response:2});
      globalThis.operations = [];
      globalThis.saveCount = 0;
      ipcMain.on('app-message', (_, message) => {
        if (message.type === 'saveDocument') globalThis.saveCount++;
        if (message.type === 'editSource') globalThis.operations.push(1);
        if (message.type === 'changed') globalThis.operations.push(message.changes?.length);
      });
    });
    const locate = id => page.locator('#' + id);
    const query = locate('find-query'), field = locate('replace-value');
    const count = expected => page.waitForFunction(expected => document.getElementById('find-count').textContent === expected, expected);
    const check = async (value, operations, edited = false) => {
      const actual = await app.evaluate(async ({BaseWindow}, {value, edited}) => {
        const doc = BaseWindow.getAllWindows().find(win => win.active).active;
        const expected = '# Header\n\n' + ((value + ' ').repeat(10) + '\n').repeat(100000) + '\n# Tail';
        // The test alone reconstructs the entire document to check every character.
        const full = await doc.source.text();
        const text = edited ? full.replace('USER_EDIT', '') : full;
        return {exact:text === expected && (!edited || full.includes('USER_EDIT')), operations:globalThis.operations};
      }, {value, edited});
      assert.equal(actual.exact, true, 'incorrect replacement or stale worker result');
      if (edited) assert.ok(actual.operations.every(count => count === 1), 'typing caused a full resync');
      if (!edited) assert.deepEqual(actual.operations, Array(operations).fill(1), 'expected a single undoable edit per action');
    };

    await page.locator('button[data-layout=editor]').click();
    await page.locator('.monaco-editor .view-lines').waitFor();
    await locate('open-find').click();
    await query.fill('x9');
    await count('1 / 1000000');
    await locate('toggle-replace').click();

    // Let the real worker finish, then hold just its message delivery. This
    // deterministically exercises a response already queued when cancelled.
    await page.evaluate(() => {
      const post = Worker.prototype.postMessage;
      window.replacementJobs = 0;
      Worker.prototype.postMessage = function(data, ...rest) {
        if (data?.type === 'start' && data.replacement) {
          window.replacementJobs++;
          if (window.holdReplacement) {
            window.holdReplacement = false;
            const handler = this.onmessage;
            this.onmessage = event => {
              if (event.data.type === 'done') window.releaseReplacement = () => handler.call(this, event);
              else handler.call(this, event);
            };
          }
        }
        return post.call(this, data, ...rest);
      };
    });
    async function replaceAndUndo(template, value, operations) {
      await field.fill(template);
      const started = Date.now();
      await locate('replace-all').click();
      await count('0 / 0');
      console.log('1M matches, through search refresh', Date.now() - started, 'ms');
      await check(value, operations);
      await locate('undo').click();
      await count('1 / 1000000');
      await check('x9', operations + 1);
    }
    await replaceAndUndo('$1', '$1', 1); // literal mode preserves dollar signs
    await locate('find-regex').click();
    await query.fill('(?<letter>x)(9)');
    await count('1 / 1000000');
    await query.press('Shift+Enter');
    await count('1000000 / 1000000');
    await page.waitForFunction(length => {
      const editor = document.getElementById('editor');
      return +editor.dataset.end === length && editor.querySelector('.find-current')?.getBoundingClientRect().width > 0;
    },original.length);
    await query.press('Enter');
    await count('1 / 1000000');
    await page.waitForFunction(() => {
      const editor = document.getElementById('editor');
      return +editor.dataset.start === 0 && editor.querySelector('.find-current')?.getBoundingClientRect().width > 0;
    });
    await replaceAndUndo('$2$<letter>', '9x', 3);
    assert.equal(await page.evaluate(() => window.replacementJobs), 2);

    const hold = async () => {
      await page.evaluate(() => { window.holdReplacement = true; });
      await locate('replace-all').click();
      await page.waitForFunction(() => !!window.releaseReplacement);
      assert.ok(await locate('replace-all').isDisabled());
    };
    const release = () => page.evaluate(() => {
      window.releaseReplacement();
      delete window.releaseReplacement;
    });
    await hold();
    await locate('find-close').click();
    await release();
    await check('x9', 4);
    await locate('open-find').click();
    await count('1 / 1000000');
    await hold();
    await query.fill('unmatched');
    await release();
    await count('0 / 0');
    await check('x9', 4);
    await query.fill('(?<letter>x)(9)');
    await count('1 / 1000000');
    await hold();
    await field.fill('new template');
    await release();
    await check('x9', 4);
    await hold();
    await page.locator('button[data-layout=horizontal]').click();
    await release();
    await count('1 / 1000000');
    await check('x9', 4);
    await page.locator('button[data-layout=editor]').click();
    await count('1 / 1000000');

    // One hit and one capture both span the entire set of cache pages. The
    // replacement must copy the body by range and remain one undo operation.
    await query.fill('(?<heading># Header)(?<body>[\\s\\S]*)(?<tail># Tail)');
    await count('1 / 1');
    await field.fill('$<tail>$<body>$<heading>');
    await locate('replace-one').click();
    await count('0 / 0');
    assert.equal(await app.evaluate(async ({BaseWindow}) => {
      const doc = BaseWindow.getAllWindows().find(win => win.active).active;
      const expected = '# Tail\n\n' + ('x9 '.repeat(10) + '\n').repeat(100000) + '\n# Header';
      return (await doc.source.text()) === expected;
    }), true);
    await locate('undo').click();
    await count('1 / 1');
    await check('x9', 6);
    console.log('PASS single cross-page capture and one undo', original.length, 'UTF-16 units');
    await query.fill('(?<letter>x)(9)');
    await count('1 / 1000000');
    // A save and a print command issued after Replace All must both see
    // the committed replacement, even if its last worker reply is delayed.
    const saved = async (count, expected) => {
      for (let i = 0; i < 200; i++) {
        if (await app.evaluate(({BaseWindow}, target) => {
          const doc = BaseWindow.getAllWindows().find(win => win.active).active;
          return globalThis.saveCount === target && !doc.saving && !doc.dirty;
        },count)) break;
        await page.waitForTimeout(50);
      }
      assert.ok(await fs.readFile(file,'utf8') === expected, 'saved a stale version');
    };
    await field.fill('$2$<letter>');
    await hold();
    await page.evaluate(() => {
      document.getElementById('save-file').click();
      window.printPending = window.beginPDFExport().then(() => window.nextPDFExport())
        .then(({html}) => html.includes('9x 9x') && !html.includes('x9 x9'), () => false)
        .finally(() => window.finishPDFExport());
    });
    assert.equal(await app.evaluate(() => globalThis.saveCount), 0, 'save raced ahead of replacement');
    await release();
    await count('0 / 0');
    await saved(1,original.replaceAll('x9','9x'));
    assert.equal(await page.evaluate(() => window.printPending), true);
    await check('9x', 7);
    await locate('undo').click();
    await count('1 / 1000000');
    await check('x9', 8);
    await locate('save-file').click();
    await saved(2,original);
    console.log('PASS immediate save and PDF both use the complete replacement');
    // Undo restores the previous selection at the end of the file. Navigate
    // back to the top before clicking the first visible line of the editor.
    await query.press('Enter');
    await count('2 / 1000000');
    await page.waitForFunction(() => {
      const editor = document.getElementById('editor');
      return +editor.dataset.start === 0 && editor.querySelector('.find-current')?.getBoundingClientRect().width > 0;
    });
    await hold();
    await page.locator('.monaco-editor .view-lines').click({position:{x:4, y:8}});
    await page.keyboard.insertText('USER_EDIT');
    await release();
    await count('1 / 1000000');
    await check('x9', null, true);
    assert.ok((await fs.readFile(file, 'utf8')) === original);
    assert.deepEqual(errors, []);
    console.log('PASS 1M literal/regex replacements, single undo, stale results after close, query/template change, layout switch and typing');
  } catch (error) {
    console.error(errors, await page.evaluate(() => {
      const editor = document.getElementById('editor');
      return {source:{...editor.dataset}, busy:editor.getAttribute('aria-busy'),
        count:document.getElementById('find-count').innerText,
        selected:[...editor.querySelectorAll('.find-current')].map(e=>e.textContent.slice(0,30)),
        last:[...editor.querySelectorAll('.view-line')].slice(-3).map(e=>e.textContent.slice(-50)),
        problem:document.getElementById('source-message').textContent};
    }).catch(() => null));
    throw error;
  } finally {
    await app.evaluate(({dialog}) => {dialog.showMessageBox = async () => ({response:2});}).catch(() => {});
    await app.close();
    await fs.rm(dir, {recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
