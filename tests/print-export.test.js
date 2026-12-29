import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {maxPageChars, readDefinitions, streamIndex} from '../web/src/preview-index.js';
import {readSize} from '../web/src/document-source.js';

test('the print worker indexes 90k headings but only transfers the next range and its markup', async t => {
  let result, reads = 0;
  globalThis.self = {postMessage(value) { result = value; }};
  t.after(() => { delete globalThis.self; });
  await import('../web/src/preview-worker.js');
  async function send(message) {
    result = null;
    await self.onmessage({data:{id:1, print:true, ...message}});
    assert.ok(result);
    assert.notEqual(result.type, 'error', result.message);
    assert.ok(!result.pages && !result.headings && !result.spans);
    if (result.type === 'definitions') {
      assert.equal(message.references, undefined);
      const references = await readDefinitions(result.ranges, (start, size) => {
        reads++;
        assert.ok(size <= 32 * 1024);
        return text.slice(start, start + size);
      });
      return send({...message, references});
    }
    return result;
  }
  const extra = ['a', 'b', 'c'].map(id => '[' + id + ']: https://example.org/' + id.repeat(3000)).join('\n');
  const text = '# First\n\n[site][url] [A][a] [B][b] [C][c]\n\nFormula $x^2$\n\n![picture](icon.png)\n\n' +
    '## Content\n'.repeat(90000) + '\n<!--\nPrivate\n-->\n\n# Last\n\n[url]: https://example.org/\n' + extra;
  for (let start = 0; start < text.length; start += readSize) {
    const chunk = text.slice(start, start + readSize);
    const last = start + chunk.length === text.length;
    const reply = await send({type:'chunk', text:chunk, first:start === 0, last, skipFirst:true});
    assert.equal(reply.type, last ? 'index' : 'next');
  }
  let count = 0, number = 0;
  while (result.next) {
    const {from, to} = result.next;
    assert.ok(to > from && to - from <= maxPageChars);
    const {html} = await send({type:'page', number:number++, raw:text.slice(from, to)});
    if (number === 1) {
      assert.match(html, /First/);
      assert.equal(reads, 1);
      for (const id of ['a','b','c']) assert.ok(html.includes('https://example.org/' + id.repeat(3000)));
      assert.match(html, /href="https:\/\/example.org\//);
      assert.match(html, /<svg/);
      assert.match(html, /<img src="icon.png"/);
    }
    assert.doesNotMatch(html, /Private/);
    count += (html.match(/>Content<\/h2>/g) || []).length;
  }
  assert.equal(count, 90000);
  assert.match(result.html, /Last/);
  assert.ok(number > 600);

  const refs = Array.from({length:50}, (_, i) => '[r' + i + ']');
  const large = refs.join(' ') + '\n\n' + 'more\n\n'.repeat(150) +
    refs.map(ref => ref + ': https://example.org/' + 'a'.repeat(3000)).join('\n');
  const {next} = await send({type:'chunk', text:large, first:true, last:true, skipFirst:true});
  await self.onmessage({data:{type:'page', print:true, id:1, number:0, raw:large.slice(next.from, next.to)}});
  assert.equal(result.type, 'error');
  assert.equal(result.definition, true);
  assert.match(result.message, /per-page limit/);
});

test('print indexing keeps cross-page definitions and table headers without an outline copy', () => {
  const stream = streamIndex({skipHeadings:true});
  stream.append('# Heading\n\nTitle\n=====\n\n[site][url]\n\n| Name | Value |\n|---|---|\n' + '| Name | 42 |\n'.repeat(200));
  const index = stream.append('\n[url]: https://example.org/\n', true);
  assert.deepEqual(index.headings, []);
  assert.ok(index.definitions.has('url'));
  assert.ok(index.pages.some(page => page.prefix?.startsWith('| Name | Value |')));
});

test('macOS streams PDF bytes before close and commits only complete, uncontested files',
  {skip:process.platform !== 'darwin'}, async () => {
    const read = name => fs.readFile(new URL(name, import.meta.url), 'utf8');
    const output = (await read('../macos/main.swift')).match(/private final class PDFOutput \{[\s\S]*?\n\}/)?.[0];
    const revision = (await read('../macos/DocumentCache.swift')).match(/struct DocumentRevision: Equatable \{[\s\S]*?\n\}/)?.[0];
    assert.ok(output && revision);
    const checks = await read('print-export.swift');
    const result = spawnSync('swift', ['-e', ['import Foundation', 'import CoreGraphics', revision, output, checks].join('\n')], {
      encoding:'utf8', timeout:60000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
