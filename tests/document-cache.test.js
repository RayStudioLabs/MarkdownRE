import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('macOS preview cache preserves Unicode, ranges, file snapshots and save format', {skip:process.platform !== 'darwin'}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-cache-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const read = url => fs.readFile(new URL(url, import.meta.url), 'utf8');
  const source = await read('../macos/DocumentCache.swift');
  const checks = await read('document-cache.swift');
  const result = spawnSync('swift', ['-'], {
    cwd:dir, env:{...process.env, TMPDIR:dir}, input:source + '\n' + checks, encoding:'utf8', timeout:60000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
