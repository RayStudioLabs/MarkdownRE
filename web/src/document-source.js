// The native host owns an immutable, document-scoped snapshot. Offsets in
// this protocol are UTF-16 code units, never byte offsets or filesystem paths.
export const readSize = 256 * 1024;
let nextRequest = 0;

export function documentSource({id, length}, bridge, failed) {
  const pending = new Map();
  let full, closed = false;
  function request(key, type, data) {
    if (closed) return Promise.reject(new Error(failed()));
    return new Promise((resolve, reject) => {
      // A successful open hands ownership to the editor and releases the
      // snapshot in the host. Accept a late reply until close/reload.
      const timer = key === 'full' ? null : setTimeout(() => {
        pending.delete(key);
        reject(new Error(failed()));
      }, 30000);
      pending.set(key, {resolve, reject, timer, ...data});
      bridge(type, {sourceId:id, ...data});
    });
  }
  return {
    length,
    read(start, size) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start < 0 ||
          size < 1 || size > readSize || start + size > length) return Promise.reject(new Error(failed()));
      const key = ++nextRequest;
      return request(key, 'readSource', {request:key, start, length:size});
    },
    async snapshot() {
      // Used only for explicit full-document operations, never for scrolling.
      const pieces = [];
      for (let start = 0; start < length;) {
        const text = await this.read(start, Math.min(readSize, length - start));
        pieces.push(text);
        start += text.length;
      }
      return pieces.join('');
    },
    open() {
      // A second layout click during transfer must not launch another load.
      full ||= request('full', 'openSource', {}).finally(() => { full = null; });
      return full;
    },
    receive(message) {
      if (message.sourceId !== id) return;
      const key = message.type === 'sourceText' ? 'full' : message.request;
      const item = pending.get(key);
      if (!item) return;
      pending.delete(key);
      clearTimeout(item.timer);
      const size = message.text?.length;
      const valid = key === 'full' ? size === length : size === item.length || size === item.length - 1;
      if (message.error || typeof message.text !== 'string' || !valid || !size) {
        item.reject(new Error(message.error || failed()));
      } else item.resolve(message.text);
    },
    close() {
      closed = true;
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error(failed()));
      }
      pending.clear();
    }
  };
}
