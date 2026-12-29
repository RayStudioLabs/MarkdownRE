import {isLargeText, isLargeDocument} from './document-size.js';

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
  let lastFocus;
  function focus() {
    const paged = getPaged();
    if (!paged) { lastFocus = null; return; }
    const sourceId = paged.source.id;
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
    if (targetsEditor(event) && getPaged()?.keydown(event)) prevent(event);
  }, true);
  for (const type of ['beforeinput','compositionstart']) document.addEventListener(type, event => {
    if (!targetsEditor(event)) return;
    const page = getPaged();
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
    const text = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    if (!text) return;
    const page = getPaged();
    if (page && !page.ready) { prevent(event); return; }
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
      if (paged) paged.command(command);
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
  return {focus, nativeEdit};
}
