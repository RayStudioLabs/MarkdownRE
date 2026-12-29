import test from 'node:test';
import assert from 'node:assert/strict';
import {compileReplacement, replaceMatches} from '../web/src/find-replace.js';

test('single and bulk replacements share named, numbered, escaped and literal tokens', () => {
  const pattern = /(?<letter>x)(9)(Y)?/gimu;
  const match = pattern.exec('x9');
  const template = "$$|$&|$1|$01|$2|$3|$4|$12|$0|$<letter>|$<unknown>|$`|$'";
  const expected = "$|x9|x|x|9||$4|x2|$0|x||$`|$'";
  assert.equal(compileReplacement(template, true)(match), expected);
  assert.equal(compileReplacement(template, false)(match), template);
  assert.equal(replaceMatches('x9 x9', /(?<letter>x)(9)(Y)?/gimu, {template, regex:true}), expected + ' ' + expected);
  assert.equal(replaceMatches('x9', /(x)9/gu, {template:'$<letter>', regex:true}), '$<letter>');
  assert.equal(replaceMatches('x9', /x9/gu, {template, regex:false}), template);
});

test('unicode, zero-width matches, lookbehind and multiline anchors retain their original context', () => {
  const regex = true;
  assert.equal(replaceMatches('😀a', /(?=.)/gu, {template:'-', regex}), '-😀-a');
  assert.equal(replaceMatches('ab\nab', /(?<=a)b$/gmu, {template:'$&!', regex}), 'ab!\nab!');
  assert.equal(replaceMatches('a\nb\nc', /^(.)\n(.)$/gmu, {template:'$2\n$1', regex}), 'b\na\nc');
  assert.equal(replaceMatches('x'.repeat(10000), /x/gu, {template:'', regex}), '');
  assert.equal(replaceMatches('start ' + 'x9 '.repeat(10000) + 'end', /(x)(9)/gu, {template:'$2$1', regex}),
    'start ' + '9x '.repeat(10000) + 'end');
});
