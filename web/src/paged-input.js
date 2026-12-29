import {isLargeText, isLargeDocument} from './document-size.js';
import {writeSize} from './document-source.js';

// ClipboardEvent supplies a single string. Keep just this reference and
// normalize one chunk at a time, including CRLF and astral characters at cuts.
export function* pasteChunks(raw) {
  for (let start = 0; start < raw.length;) {
    let end = Math.min(raw.length, start + writeSize);
    if (end < raw.length && ((raw[end - 1] === '\r' && raw[end] === '\n') ||
        /[\uD800-\uDBFF]/.test(raw[end - 1]))) end--;
    yield {text:raw.slice(start, end).replace(/\r\n?/g, '\n'), end};
    start = end;
  }
}

function pasteRanges(editor, page) {
  if (page?.outside) {
    const [start, end] = page.selection;
    return [{rangeOffset:start, rangeLength:end - start}];
  }
  const model = editor.getModel();
  const offset = p => page ? page.global(p) : model.getOffsetAt(p);
  return editor.getSelections().map((selection, index) => {
    const start = offset(selection.getStartPosition()), end = offset(selection.getEndPosition());
    return {rangeOffset:start, rangeLength:end - start, index};
  }).sort((a, b) => b.rangeOffset - a.rangeOffset);
}

// Leave ordinary pastes to Monaco. For multiple cursors, spread one input
// line per selection when their counts match, otherwise paste at each cursor.
export function pasteEdits(model, selections, page, text) {
  if (page?.outside) {
    const [start, end] = page.selection;
    return [{rangeOffset:start, rangeLength:end-start, text}];
  }
  const count = selections.length;
  const lines = count > 1 ? (text.endsWith('\n') ? text.slice(0,-1) : text).split('\n', count+1) : null;
  const spread = lines?.length === count;
  const large = isLargeText(text);
  const breaks = spread || large ? 0 : text.split('\n').length - 1;
  let size = model.getValueLength(), rows = model.getLineCount();
  const offset = p => page ? page.global(p) : model.getOffsetAt(p);
  const changes = selections.map((selection, i) => {
    const start = offset(selection.getStartPosition()), end = offset(selection.getEndPosition());
    const insert = spread ? lines[i] : text;
    size += insert.length - (end - start);
    rows += breaks - (selection.endLineNumber - selection.startLineNumber);
    return {rangeOffset:start, rangeLength:end-start, text:insert};
  });
  const needed = page ? text.length * count >= 4096 || breaks * count >= 64 : isLargeDocument(size,rows);
  if (!large && !needed) return;
  return changes.sort((a,b) => b.rangeOffset - a.rangeOffset);
}

// These listeners precede Monaco's clipboard and key handlers. Commands in
// the find/replace fields and selections in the preview stay native.
export function pagedInput({getEditor, getPaged, editing, bridge, promote}) {
  const container = document.getElementById('editor');
  const targetsEditor = event => editing() && container.contains(event.target);
  const progress = document.getElementById('paste-progress');
  const error = document.getElementById('paste-error');
  let lastFocus, pending, errorTimer;
  function track(task) {
    pending = task;
    const clear = () => { if (pending === task) pending = null; };
    task.then(clear, () => {
      if (pending !== task) return;
      clear();
      error.hidden = false;
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => { error.hidden = true; }, 8000);
    });
  }
  // Preserve command order across an asynchronous paste, including a
  // second paste or an immediate Undo followed by Save.
  function afterPaste(action, failed = () => {}) {
    if (pending) pending.then(action, failed);
    else action();
  }
  function enqueue(action) {
    if (!pending) return false;
    const page = getPaged();
    track(pending.then(async () => {
      if (page !== getPaged() || page?.disposed) return;
      if (page && !page.ready) await page.waitForView();
      return action();
    }));
    return true;
  }
  async function transfer(editor, page, raw) {
    if (page && !page.ready) await page.waitForView();
    if (page !== getPaged() || editor !== getEditor() || page?.disposed) throw new Error('Editor changed');
    const changes = pasteRanges(editor, page);
    page ||= promote().promote();
    const timer = setTimeout(() => { progress.hidden = false; }, 180);
    const meter = progress.querySelector('progress');
    meter.max = raw.length;
    meter.value = 0;
    try {
      await page.pasteChunks(changes, async transaction => {
        if (typeof raw === 'string') {
          for (const {text, end} of pasteChunks(raw)) {
            await transaction.append(text);
            meter.value = end;
          }
        } else {
          // Native paste already wrote the block. Only its index needs to
          // be built here, without a second trip back across the bridge.
          for (let start = 0; start < raw.length;) {
            start = await transaction.pull(raw.pasteId, start);
            meter.value = start;
          }
        }
      });
    } finally {
      clearTimeout(timer);
      progress.hidden = true;
    }
  }
  function nativePaste({pasteId, length}) {
    const editor = getEditor();
    // A token is issued by the app for a single explicit paste action.
    const release = () => bridge('endPaste', {pasteId});
    if (!editor || !editing() || !container.contains(document.activeElement)) return release();
    error.hidden = true;
    const action = () => transfer(editor, getPaged(), {pasteId, length}).finally(release);
    if (!enqueue(action)) track(action());
    else pending.catch(release);
  }
  function focus() {
    const paged = getPaged();
    if (!paged && window.desktopBridge) { lastFocus = null; return; }
    const sourceId = paged?.source.id || '';
    const focused = editing() && container.contains(document.activeElement);
    const history = focused || (editing() && !!document.activeElement?.closest('#toolbar'));
    const key = [sourceId, focused, history].join('/');
    if (lastFocus !== key) {
      lastFocus = key;
      bridge('sourceFocus', {sourceId, focused, history});
    }
  }
  document.addEventListener('focusin', focus);
  document.addEventListener('focusout', () => queueMicrotask(focus));
  const prevent = event => { event.preventDefault(); event.stopImmediatePropagation(); };
  document.addEventListener('keydown', event => {
    if (!targetsEditor(event)) return;
    if (pending && !event.isComposing) {
      const command = event.metaKey || event.ctrlKey;
      // Holding the paste shortcut must not queue a copy of the clipboard
      // for every keyboard repeat while a transfer is already under way.
      if (command && event.repeat && event.key.toLowerCase() === 'v') return prevent(event);
      if (command && ['z','y'].includes(event.key.toLowerCase())) {
        const undo = event.key.toLowerCase() === 'z' && !event.shiftKey;
        enqueue(() => getPaged().command(undo ? 'undo' : 'redo'));
        return prevent(event);
      }
      if (!command && !event.altKey && (event.key.length === 1 || event.key === 'Enter')) {
        const text = event.key === 'Enter' ? '\n' : event.key;
        enqueue(() => getEditor().trigger('keyboard','type',{text}));
        return prevent(event);
      }
    }
    if (getPaged()?.keydown(event)) prevent(event);
  }, true);
  for (const type of ['beforeinput','compositionstart']) document.addEventListener(type, event => {
    if (!targetsEditor(event)) return;
    const page = getPaged();
    if (pending && event.inputType === 'insertText' && event.data) {
      const text = event.data;
      enqueue(() => getEditor().trigger('keyboard','type',{text}));
      return prevent(event);
    }
    page?.restoreCaret();
    if (page && event.inputType === 'insertText') {
      page.inserting = true;
      queueMicrotask(() => { page.inserting = false; });
    }
  }, true);
  for (const type of ['copy','cut']) document.addEventListener(type, event => {
    if (targetsEditor(event) && getPaged()?.command(type)) prevent(event);
  }, true);
  document.addEventListener('paste', event => {
    const editor = getEditor();
    if (!editor || !targetsEditor(event) || !event.clipboardData) return;
    const raw = event.clipboardData.getData('text/plain');
    if (!raw) return;
    error.hidden = true;
    if (enqueue(() => transfer(editor, getPaged(), raw))) return prevent(event);
    const page = getPaged();
    if ((page && !page.ready) || raw.length > writeSize) {
      prevent(event);
      track(transfer(editor, page, raw));
      return;
    }
    const text = raw.replace(/\r\n?/g, '\n');
    const changes = pasteEdits(editor.getModel(), editor.getSelections(), page, text);
    if (!changes) return;
    prevent(event);
    if (page) page.paste(changes);
    else promote().paste(changes);
  }, true);
  function nativeEdit(command) {
    const editor = getEditor(), paged = getPaged();
    const typing = document.activeElement?.closest('#find-panel');
    if (editor && !typing && (command === 'undo' || command === 'redo')) {
      editor.focus();
      if (paged) {
        if (!enqueue(() => paged.command(command))) paged.command(command);
      }
      else editor.trigger('native-menu',command,null);
      return;
    }
    if (paged && editing() && container.contains(document.activeElement)) {
      if (paged.command(command)) return;
      if (command === 'copy' || command === 'cut') {
        if (!window.desktopBridge) {
          document.execCommand(command);
          return;
        }
      }
    }
    if (window.desktopBridge) bridge('nativeEdit', {command});
    else document.execCommand(command);
  }
  return {focus, nativePaste, nativeEdit, enqueue, afterPaste, settled:() => pending || Promise.resolve()};
}
