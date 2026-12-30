import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('macOS workspace snapshots are private, streamed and safe across failed writes', {skip:process.platform !== 'darwin'}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownre-workspace-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const input = await Promise.all(['../macos/DocumentCache.swift','../macos/Workspace.swift','workspace-store.swift']
    .map(file => fs.readFile(new URL(file,import.meta.url), 'utf8')));
  const result = spawnSync('swift', ['-'], {
    cwd:dir, env:{...process.env, TMPDIR:dir}, input:input.join('\n'), encoding:'utf8', timeout:90000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
