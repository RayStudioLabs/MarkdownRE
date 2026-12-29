import FindWorker from './find-worker.js?worker';
import {readSize} from './document-source.js';

// Keep offsets, not a RegExp match object (with its input) per occurrence.
export function runFind({getText, source, width, pattern, replacement, finish, fail}) {
  let worker, start = 0, cancelled = false;
  const timer = setTimeout(() => {
    try {
      worker = new FindWorker();
      worker.onmessage = ({data}) => {
        if (cancelled) return;
        if (data.more) read();
        else {
          cancel();
          finish(replacement ? data.text : data.matches);
        }
      };
      worker.onerror = worker.onmessageerror = failed;
      read();
    } catch { failed(); }
  }, replacement ? 0 : 120);

  function cancel() {
    cancelled = true;
    clearTimeout(timer);
    worker?.terminate();
  }
  function failed() {
    if (cancelled) return;
    cancel();
    fail();
  }
  async function read() {
    try {
      const text = source ? await source.read(start, Math.min(readSize, source.length - start)) : getText();
      if (cancelled) return;
      const end = start + text.length;
      worker.postMessage({pattern, width, start, text, replacement, last:!source || end === source.length});
      start = end;
    } catch { failed(); }
  }
  return cancel;
}
