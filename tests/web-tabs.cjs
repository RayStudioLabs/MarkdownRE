// Run after npm run build with Playwright Chromium and WebKit installed.
const {chromium, webkit} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(engine) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width:640,height:500}});
    page.setDefaultTimeout(4000);
    await page.route('http://localhost/**', route => {
      const file = new URL(route.request().url()).pathname.slice(1) || 'index.html';
      return route.fulfill({path:path.join(__dirname,'../web-dist',file)});
    });
    await page.addInitScript(() => {
      window.actions = [];
      window.layouts = [];
      window.desktopBridge = {
        onMessage() {},
        postMessage(message) {
          if (message.type === 'tab') window.actions.push([message.action,message.id,message.all === true]);
          if (message.type === 'layout') window.layouts.push(message.layout);
        }
      };
    });
    await page.goto('http://localhost/');
    await page.waitForFunction(() => typeof window.receiveNative === "function");
    const name = '很长的文件名 <a> & Пример, notes for the next meeting.md';
    const items = ['a.md', name, 'meeting-notes.md','four.md','five.md','six.md'].map((name,i) => ({name,id:String(i),dirty:i === 1}));
    await page.evaluate(items => window.receiveNative({type:'tabs',items,active:'0'}),items);
    const tabs = page.locator('.tab-select'), tip = page.locator('#tab-tip');
    assert.equal(await tabs.count(),6);
    assert.equal((await tabs.first().boundingBox()).y,0);
    await page.evaluate(items => window.receiveNative({type:'tabs', items, active:'5', pending:true}),items);
    assert.equal(await page.locator('#tab-bar').isVisible(),true);
    assert.equal(await tabs.last().getAttribute('aria-selected'),'true');
    assert.equal(await page.locator('#workspace').evaluate(el=>el.inert && getComputedStyle(el).opacity==='0'),true);
    assert.equal(await page.locator('#toolbar').evaluate(el=>el.inert),true);
    await page.evaluate(items => window.receiveNative({type:'tabs',items,active:'0'}),items);
    assert.equal(await page.locator('#workspace').evaluate(el=>!el.inert && getComputedStyle(el).opacity==='1'),true);
    assert.equal(await page.locator('#toolbar').evaluate(el=>el.inert),false);
    await tabs.nth(1).hover();
    await tip.waitFor();
    assert.equal(await tip.textContent(), name);
    await tabs.nth(2).hover();
    await tip.waitFor();
    assert.equal(await tip.textContent(), items[2].name);
    await page.setViewportSize({width:1280,height:500});
    await tabs.nth(2).hover();
    await page.waitForTimeout(500);
    assert.equal(await tip.isVisible(),false);
    await tabs.nth(1).click();
    await page.locator('.tab-close').first().click();
    for (const [source,cancel] of [[tabs.nth(1),false], [page.locator('#drag-tabs'),false], [tabs.nth(2),true]]) {
      await source.hover();
      await page.mouse.down();
      await page.mouse.move(400,250);
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    }
    assert.deepEqual(await page.evaluate(() => window.actions), [
      ['select','1',false],['close','0',false],
      ['start','1',false],['end','1',false],
      ['start','0',true],['end','0',true],
      ['start','2',false],['cancel','2',false]
    ]);
    // Returning to the old tab must accept the next keystroke without a click.
    await page.evaluate(()=>window.receiveNative({type:'document', text:'Original', hasFile:false}));
    await page.locator('button[data-layout=editor]').click();
    const lines = page.locator('.monaco-editor .view-lines');
    await lines.click({timeout:15000});
    await page.keyboard.insertText('before');
    await page.waitForFunction(()=>document.querySelector('.view-lines').innerText.includes('before'));
    await page.evaluate(items=>window.receiveNative({type:'tabs',items,active:'5',pending:true}),items);
    await page.waitForFunction(()=>document.activeElement===document.body);
    await page.evaluate(items=>window.receiveNative({type:'tabs',items,active:'0'}),items);
    await page.keyboard.insertText('after');
    await page.waitForFunction(()=>document.querySelector('.view-lines').innerText.includes('beforeafter'));
    assert.match(await lines.innerText(),/Original/);
    await page.evaluate(()=>window.receiveNative({type:'layout', layout:'vertical'}));
    assert.deepEqual(await page.evaluate(()=>window.layouts),['editor','vertical']);

    for (const start of [false,true]) {
      await page.goto(start ? 'http://localhost/?start' : 'http://localhost/');
      await page.waitForFunction(() => typeof window.receiveNative === 'function');
      if (!start) {
        await page.evaluate(()=>window.receiveNative({type:'document', text:'Recovered', layout:'horizontal', hasFile:true}));
        assert.equal(await page.locator('#workspace').getAttribute('data-layout'),'horizontal');
        await lines.waitFor({timeout:15000});
        await page.waitForFunction(()=>document.querySelector('.view-lines').innerText.includes('Recovered'));
        assert.deepEqual(await page.evaluate(()=>window.layouts),[]);
      }
      const detail = '<img src=x onerror="window.injection=true"> 中文 & русский.md';
      await page.evaluate(detail=>{
        window.receiveNative({type:'language', language:'en'});
        window.receiveNative({type:'workspaceNotice', key:'workspaceDraftFailed', detail});
      },detail);
      const notice = page.locator('#workspace-notice');
      assert.ok(await notice.isVisible());
      assert.equal(await notice.locator('img').count(),0);
      assert.equal(await page.locator('#workspace-detail').textContent(),detail);
      assert.match(await page.locator('#workspace-message').textContent(),/draft/);
      await page.evaluate(()=>window.receiveNative({type:'language', language:'zh-Hans'}));
      assert.match(await page.locator('#workspace-message').textContent(),/草稿/);
      await page.locator('#dismiss-notice').click();
      assert.ok(await notice.isHidden());
    }
    console.log('PASS tab strip',engine.name());
  } finally { await browser.close(); }
}

(async () => { for (const engine of [chromium,webkit]) await check(engine); })()
  .catch(error => {console.error(error); process.exitCode=1;});
