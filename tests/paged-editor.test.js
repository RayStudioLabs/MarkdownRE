import test from 'node:test';
import assert from 'node:assert/strict';
import {PagedEditor} from '../web/src/paged-editor.js';
import {EditorRows} from '../web/src/editor-rows.js';
import {PieceDocument} from '../web/src/piece-document.js';

// The desktop tests exercise the real widget. Here disk completions are
// deliberately delivered out of order, including cases too short to time.
function controlled() {
  const text = '0123456789\n'.repeat(10000);
  const book = new PieceDocument({length:text.length});
  book.scan(text,0);
  book.change([{rangeOffset:1, rangeLength:0, text:'!'}]);
  const requests = [], errors = [];
  const source = {
    book,
    get version() { return book.version; },
    history(action) { return book.history(action)?.cursor; },
    read(start,length) { return new Promise((resolve,reject) => {
      requests.push({start, length, reject, complete:() => resolve(text.slice(start, start+length))});
    }); }
  };
  const rows = new EditorRows(book), area = rows.plan(0);
  const page = Object.assign(Object.create(PagedEditor.prototype), {
    source, book, rows, anchor:1, head:1, request:0, displayVersion:1,
    window:rows.project(area, ('0!'+text.slice(1)).slice(0, area.end)),
    editor:{getLayoutInfo:() => ({height:500}), updateOptions(){}},
    module:{lineHeight:()=>20}, container:{setAttribute(){}, removeAttribute(){}},
    changed(){}, windowChanged(){}, limited(){}, failed:error=>errors.push(error),
    apply(window) {
      this.window = window;
      this.displayVersion = source.version;
      this.loading(false);
    }
  });
  return {page, requests, errors, text};
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('cancelling find during undo never unlocks stale text, even if the undo read arrives first',async () => {
  const {page,requests,text} = controlled();
  assert.equal(page.ready,true);
  page.history('undo');
  let current = true;
  const find = page.reveal(50000,50005,()=>current);
  current = false;
  assert.equal(requests.length,2);
  requests[0].complete();
  await flush();
  assert.equal(page.ready,false);
  requests[1].complete();
  assert.equal(await find,null);
  assert.equal(requests.length,3);
  assert.equal(page.ready,false);
  requests[2].complete();
  await flush();
  assert.equal(page.ready,true);
  assert.equal(page.displayVersion,2);
  assert.equal(page.window.text,text.slice(0,page.window.end));
});

test('a failed history read stays locked until a successful retry', async () => {
  const {page, requests, errors} = controlled();
  page.history('undo');
  requests[0].reject(new Error('injected'));
  await flush();
  assert.equal(errors[0].message,'injected');
  assert.equal(page.ready,false);
  page.reloadAt(page.head);
  requests[1].complete();
  await flush();
  assert.equal(page.ready,true);
  assert.equal(page.displayVersion,2);
});

test('a coalesced local edit can never replace an off-window selection', async () => {
  const {page, requests} = controlled();
  page.anchor = 0;
  page.head = page.book.length;
  const previous = page.book.pieces;
  page.modelChanged({changes:[{rangeOffset:0,rangeLength:page.window.text.length,text:'    '+page.window.text}]});
  assert.equal(page.ready,false);
  assert.equal(page.source.version,1);
  assert.equal(page.book.pieces,previous);
  await flush();
  assert.equal(requests.length,1);
});

test('cross-window cut waits for a successful copy and a matching version and selection', async () => {
  const {page} = controlled();
  const calls = [];
  let finish;
  page.source.copy = (start, length) => new Promise(resolve => {
    calls.push([start,length]); finish = resolve;
  });
  page.replace = (...args) => calls.push(args);
  page.anchor = 20;
  page.head = page.book.length-10;
  const [a,b] = page.selection;
  const first = page.copy(true);
  page.head--;
  finish();
  await first;
  assert.deepEqual(calls, [[a,b-a]]);
  page.head++;
  const second = page.copy(true);
  finish();
  await second;
  assert.deepEqual(calls.at(-1),[a,b,'']);
});

test('an immediate paste waits for the logical undo selection, including superseded and failed reads', async () => {
  const {page, requests} = controlled();
  page.history('undo');
  let pasted;
  const task = page.waitForView().then(() => { pasted = page.window.text.slice(0, 3); });
  const reveal = page.load(page.rows.plan(0),0);
  requests[0].complete();
  await flush();
  assert.equal(pasted,undefined);
  requests[1].complete();
  await Promise.all([reveal,task]);
  assert.equal(pasted,'012');
  page.history('redo');
  const waiting = page.waitForView();
  requests[2].reject(new Error('injected'));
  await assert.rejects(waiting,/unavailable/);
  assert.equal(page.ready,false);
});
