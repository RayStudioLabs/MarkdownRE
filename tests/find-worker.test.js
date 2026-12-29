import test from 'node:test';
import assert from 'node:assert/strict';
import {startFind} from '../web/src/long-find.js';

function signal() {
  let send;
  const wait = new Promise(resolve => { send = resolve; });
  return {send,wait};
}

test('worker transport waits for append and cancels stale, failed and timed-out sessions', async () => {
  const original = globalThis.self;
  globalThis.self = {};
  try {
    await import('../web/src/find-worker.js');
    let replies;
    class Worker {
      constructor() {
        self.postMessage = (response, transfer = []) => {
          const data = structuredClone(response, {transfer});
          queueMicrotask(() => this.onmessage({data}));
        };
      }
      postMessage(data) {
        replies.push(data.type);
        self.onmessage({data:structuredClone(data)});
      }
      terminate() {}
    }
    function job(options = {}, worker = Worker, timeout) {
      replies = [];
      const result = signal(), calls = [], outcomes = [];
      const source = {version:0, length:200000, async read(start, length) { return 'x'.repeat(length); }};
      const session = {
        async append(text) { calls.push(text.length); },
        async commit() { calls.push('commit'); return source.length; },
        abort() { calls.push('abort'); },
        ...options
      };
      const cancel = startFind(worker, {
        source, pattern:/(x)/gmu, replacement:{regex:true, template:'$1'}, beginReplace:() => session,
        settled:success => outcomes.push(success),
        finish:length => result.send({length}), fail:reason => result.send({reason})
      }, timeout);
      return {source, cancel, calls, outcomes, result:result.wait};
    }

    const completed = job();
    assert.deepEqual(await completed.result, {length:200000});
    assert.deepEqual(completed.calls, [65536,65536,65536,3392,'commit']);

    assert.deepEqual(completed.outcomes, [true]);

    // A commit triggers a synchronous model-change event, which requests
    // cancellation of the old search. Save must still await its result.
    const publishing = signal(), finishCommit = signal();
    const committing = job({async commit() {
      committing.cancel();
      publishing.send();
      await finishCommit.wait;
      return 200000;
    }});
    await publishing.wait;
    assert.deepEqual(committing.outcomes, []);
    finishCommit.send();
    assert.deepEqual(await committing.result, {length:200000});
    assert.deepEqual(committing.outcomes, [true]);
    assert.ok(!committing.calls.includes('abort'));

    const waiting = signal(), release = signal();
    const cancelled = job({append() { waiting.send(); return release.wait; }});
    await waiting.wait;
    const before = replies.slice();
    cancelled.cancel();
    release.send();
    await release.wait;
    assert.deepEqual(replies, before);
    assert.deepEqual(cancelled.calls, ['abort']);
    assert.deepEqual(cancelled.outcomes, [false]);

    const stale = job({async append() { stale.source.version++; }});
    assert.deepEqual(await stale.result, {reason:'documentFailed'});
    assert.deepEqual(stale.calls, ['abort']);

    for (const method of ['append','commit']) {
      const failed = job({async [method]() { throw new Error('disk'); }});
      assert.deepEqual(await failed.result, {reason:'documentFailed'});
      assert.deepEqual(failed.outcomes, [false]);
      assert.equal(failed.calls.at(-1), 'abort');
      assert.ok(!failed.calls.includes('commit'));
    }

    const stalled = job({}, class extends Worker { postMessage() {} }, 10);
    assert.deepEqual(await stalled.result, {reason:'findTooComplex'});
    assert.deepEqual(stalled.calls, ['abort']);
    assert.deepEqual(stalled.outcomes, [false]);
  } finally {
    if (original === undefined) delete globalThis.self;
    else globalThis.self = original;
  }
});
