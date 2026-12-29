import {isLargeText, isLargeDocument} from './document-size.js';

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
  for (const type of ['copy','cut']) document.addEventListener(type, event => {
    if (targetsEditor(event) && getPaged()?.command(type)) prevent(event);
  }, true);
  document.addEventListener('paste', event => {
    const editor = getEditor();
    if (!editor || !targetsEditor(event) || !event.clipboardData || editor.getSelections().length !== 1) return;
    const text = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    if (!text) return;
    const model = editor.getModel(), selection = editor.getSelection();
    let paged = getPaged();
    if (!paged) {
      const start = model.getOffsetAt(selection.getStartPosition()), end = model.getOffsetAt(selection.getEndPosition());
      const lines = model.getLineCount() - (selection.endLineNumber - selection.startLineNumber);
      if (!isLargeText(text) && !isLargeDocument(model.getValueLength() - (end-start) + text.length,
          lines + text.split('\n').length - 1)) return;
      prevent(event);
      promote(start, end, text);
    } else if (paged.ready && (paged.outside || text.length >= 4096 || text.split('\n').length > 64)) {
      prevent(event);
      paged.replace(...paged.selection, text);
    }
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
