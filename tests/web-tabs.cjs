// Run after npm run build with Playwright Chromium and WebKit installed.
const {chromium, webkit} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

async function checkDrag(page, engine, items) {
  const publish = (items,active='0') => page.evaluate(({items,active}) =>
    window.receiveNative({type:'tabs',items,active}), {items,active});
  const tabs = page.locator('.document-tab');
  const insert = page.locator('#tab-insertion');
  const begin = async n => {
    await tabs.nth(n).locator('.tab-select').hover();
    await page.mouse.down();
  };
  const move = async (n, fraction) => {
    const box = await tabs.nth(n).boundingBox();
    await page.mouse.move(box.x + box.width * fraction, 16);
  };
  const at = async index => {
    const count = await tabs.count();
    const box = await tabs.nth(Math.min(index,count-1)).boundingBox();
    const edge = box.x + (index === count ? box.width : 0);
    await insert.waitFor({state:'visible'});
    const line = await insert.boundingBox();
    assert.equal(line.width,2);
    assert.ok(Math.abs(line.x + line.width / 2 - Math.min(page.viewportSize().width-4,edge)) < 1.5,
      'insertion line must sit on the actual boundary of tab ' + index);
    assert.equal(await insert.evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  };
  const last = () => page.evaluate(() => window.lastTabMessage);
  await page.setViewportSize({width:840,height:500});
  const sample = ['产品设计.md','版本计划.md','测试清单.md','会议纪要.md']
    .map((name,i)=>({name,id:String(i),dirty:i===1}));
  await publish(sample);
  const initial = await tabs.evaluateAll(els=>els.map(e=>e.getBoundingClientRect().x));
  await begin(0);
  await move(1,.4);
  assert.ok(await insert.isHidden(), 'no line for the original position');
  await move(1,.6);
  await at(2);
  await move(2,.6);
  await at(3);
  await publish(sample); // a native refresh must preserve pointer capture
  await at(3);
  assert.deepEqual(await tabs.evaluateAll(els=>els.map(e=>e.getBoundingClientRect().x)),initial);
  assert.ok((await page.locator('#tab-ghost').boundingBox()).y >= 34);
  if (process.env.MARKDOWNRE_TAB_SCREENSHOTS) {
    for (const theme of ['solarized-light','dark-background']) {
      await page.evaluate(theme=>window.receiveNative({type:'theme',theme}),theme);
      await page.screenshot({path:path.join(process.env.MARKDOWNRE_TAB_SCREENSHOTS,engine+'-'+theme+'.png'),
        clip:{x:0,y:0,width:840,height:75}});
    }
  }
  await page.mouse.up();
  assert.equal((await last()).index,3);
  assert.ok(await insert.isHidden());
  await begin(3);
  await move(0,.15);
  await at(0);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal((await last()).action,'cancel');
  assert.ok(await insert.isHidden());
  await begin(0);
  await move(3,.8);
  await at(4);
  await page.mouse.move(500,100);
  assert.ok(await insert.isHidden());
  await page.mouse.up();
  assert.equal((await last()).index,undefined);
  await begin(1);
  await move(3,.8);
  await at(4);
  await publish(sample.filter(item=>item.id!=='1'));
  await page.mouse.up();
  assert.equal((await last()).action,'cancel');
  assert.ok(await insert.isHidden() && await page.locator('#tab-ghost').isHidden());

  // Long strips must continue to scroll under a stationary pointer.
  await page.setViewportSize({width:640,height:500});
  await publish(Array.from({length:15},(_,i)=>({id:String(i),name:'note.md'})));
  const scroll = () => page.locator('#document-tabs').evaluate(el=>el.scrollLeft);
  const target = (show,x) => page.evaluate(({show,x})=>window.receiveNative({type:'tabTarget',show,x}),{show,x});
  assert.equal(await scroll(),0);
  const geometry = await page.evaluate(()=>window.lastTabLayout);
  await target(true);
  await at(15);
  assert.ok(await scroll()>0);
  assert.deepEqual(await page.evaluate(()=>window.lastTabLayout),geometry,
    'a temporary append preview must not change a rapid cross-window drop on the strip');
  await target(true,.3);
  assert.equal(await scroll(),0);
  await at(2);
  await target(true);
  await target(false);
  assert.equal(await scroll(),0);
  assert.ok(await insert.isHidden());
  await begin(2);
  await page.mouse.move(638,16);
  await page.waitForFunction(()=>document.querySelector('#document-tabs').scrollLeft > 100);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await scroll(),0);
  assert.ok(await insert.isHidden());
  await begin(2);
  await page.mouse.move(638,16);
  await page.waitForFunction(()=>{
    const el=document.querySelector('#document-tabs');
    return el.scrollLeft>0 && el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
  });
  await at(15);
  await page.mouse.move(16,16);
  await page.waitForFunction(()=>document.querySelector('#document-tabs').scrollLeft===0);
  await at(0);
  await page.mouse.up();
  assert.equal((await last()).index,0);
  assert.ok(await insert.isHidden());
  await publish(items);
  console.log('PASS mouse insertion, cancellation, scrolling and stable geometry',engine);
}

async function check(engine) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width:640,height:500},deviceScaleFactor:2});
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
          if (message.type === 'tabLayout') window.lastTabLayout = message;
          if (message.type === 'tab') window.lastTabMessage = message;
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
    await checkDrag(page,engine.name(),items);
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
