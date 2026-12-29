import test from 'node:test';
import assert from 'node:assert/strict';
import {FenceIndex} from '../web/src/fence-index.js';
import {documentSource} from '../web/src/document-source.js';
import {scanFence} from '../web/src/markdown-blocks.js';

test('streamed code, math and quoted fences remain sparse across arbitrary chunk boundaries', () => {
  const text = '~~~js\n' + '# literal\n'.repeat(10000) + '~~~~\n# title\n$$\nx+y\n$$\n> ```\n> body\nend\n';
  for (const width of [3, 71, 1024, 9107, text.length]) {
    const fences = new FenceIndex();
    for (let i = 0; i < text.length; i += width) fences.scan(text.slice(i,i+width), i + width >= text.length);
    assert.equal(fences.ranges.length,3);
    assert.equal(fences.carry,'');
    let incoming = null;
    for (const [line, value] of text.split('\n').entries()) {
      const expected = scanFence(value, incoming);
      const actual = scanFence(value, fences.before(line));
      assert.deepEqual(actual, expected);
      incoming = expected?.closed ? null : expected;
    }
    assert.equal(fences.unchanged(4000, '# changed'),true);
    assert.equal(fences.unchanged(4000, '~~~'),false);
    assert.equal(fences.unchanged(0, 'changed'),false);
  }
});

test('a changed delimiter invalidates only its suffix and lazily restores context after undo', async () => {
  const original = 'plain\n'.repeat(1700) + '~~~\n' + '# raw line\n'.repeat(30000) + '~~~\n# heading';
  let text = original;
  const reads = [];
  const source = documentSource({id:'a',length:text.length},(type, packet) => {
    if (type !== 'readSource') return;
    reads.push(packet);
    const {start,length,request} = packet;
    queueMicrotask(() => source.receive({type:'sourceRange',sourceId:'a',request,text:text.slice(start,start+length)}));
  }, ()=>'superseded');
  await source.index();
  reads.length = 0;
  assert.equal((await source.fenceBefore(29000)).kind,'codeblock');
  assert.equal(await source.fenceBefore(31702),null);
  assert.equal(reads.length,0);
  const start = original.indexOf('~~~');
  source.change([{rangeOffset:start, rangeLength:3, text:'abc'}],{lineText:'abc'});
  text = text.slice(0,start) + 'abc' + text.slice(start+3);
  assert.deepEqual(await Promise.all([source.fenceBefore(29000),source.fenceBefore(30000)]),[null,null]);
  assert.equal(reads[0].start,start);
  assert.ok(reads.every(r=>r.length <= 262144));
  source.history('undo');
  text = original;
  assert.equal((await source.fenceBefore(29000)).kind,'codeblock');
  assert.equal(await source.fenceBefore(31702),null);
  source.close();
});

test('a late fence read cannot resurrect the previous version', async () => {
  const original = '~~~\n' + '# raw line\n'.repeat(3000);
  let request;
  const source = documentSource({id:'f',length:original.length},(type,p) => {
    if (type === 'readSource') request = p.request;
  }, ()=>'superseded');
  source.book.scan(original,0);
  source.change([{rangeOffset:0,rangeLength:3,text:'...'}]);
  const pending = source.fenceBefore(2800);
  source.history('undo');
  source.receive({type:'sourceRange',sourceId:'f',request,text:'...'});
  await assert.rejects(pending);
  assert.equal(source.book.fences.through,0);
  source.close();
});
