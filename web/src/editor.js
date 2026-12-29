import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/markdown/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import {monacoTheme} from './themes.js';
import {isLargeText} from './document-size.js';
import {createFormatter} from './formatting-context.js';

self.MonacoEnvironment = {getWorker: () => new EditorWorker()};

export const lineHeight = editor => editor.getOption(monaco.editor.EditorOption.lineHeight);

export function pagedOptions(editor, lineNumbers, count = 0) {
  editor.updateOptions({
    lineNumbers:lineNumbers || 'on',
    lineNumbersMinChars:Math.max(5, String(count).length + 1),
    scrollbar:{vertical:lineNumbers ? 'visible' : 'auto'},
    folding:!lineNumbers,
    wordWrap:lineNumbers ? 'off' : 'on',
    readOnly:false,
    stickyScroll:{enabled:!lineNumbers}
  });
}

export function setEditorTheme(theme) {
  monaco.editor.defineTheme('markdownre-preset', monacoTheme(theme));
  monaco.editor.setTheme('markdownre-preset');
}

const largeEditors = new WeakSet();
const formatters = new WeakMap();
function sizeOptions(large) {
  return {
    wordWrap: large ? 'off' : 'on',
    maxTokenizationLineLength: large ? 4096 : 20000,
  };
}

export function updateEditorSize(editor, large) {
  if (largeEditors.has(editor) === large) return;
  if (large) largeEditors.add(editor);
  else largeEditors.delete(editor);
  editor.updateOptions(sizeOptions(large));
}

// The host has already removed the file's byte-order mark. Monaco consumes
// one leading U+FEFF on model creation/reset, so shield a literal first unit.
const modelInput = text => text.startsWith('\uFEFF') ? '\uFEFF' + text : text;

// Only reset EOL at initialization or explicit replacement, never during edits.
// Even single-line models must use LF on Windows for the native delta offsets.
export function setEditorText(editor, text) {
  editor.setValue(modelInput(text));
  editor.getModel().setEOL(monaco.editor.EndOfLineSequence.LF);
}

export function createEditor(container, theme, text) {
  setEditorTheme(theme);
  const large = isLargeText(text);
  const editor = monaco.editor.create(container, {
    value: modelInput(text), language: 'markdown', theme: 'markdownre-preset',
    automaticLayout: true, minimap: {enabled: false}, ...sizeOptions(large),
    fontSize: 14, scrollBeyondLastLine: false,
  });
  const model = editor.getModel();
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  if (large) largeEditors.add(editor);
  formatters.set(model, createFormatter(model, text));
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyY, () => {
    editor.trigger('keyboard', 'redo', null);
  }, 'editorTextFocus');
  return editor;
}

export function setWindowBoundary(editor, incoming, hasPrevious, hasNext) {
  formatters.get(editor.getModel()).boundary(incoming, hasPrevious, hasNext);
}

export function getActiveMarkdown(editor) {
  const model = editor.getModel(), selection = editor.getSelection();
  if (!model || !selection) return new Set();
  return formatters.get(model).active(selection);
}

export function canFormatSelection(editor) {
  const selection = editor.getSelection();
  return !!selection && !!formatters.get(editor.getModel())?.available(selection);
}

export function insertMarkdown(editor, kind, labels = {}) {
  const model = editor.getModel(), selection = editor.getSelection();
  if (!model || !selection) return;
  const edit = formatters.get(model).edit(selection, kind, labels);
  if (!edit) { editor.focus(); return; }
  const from = model.getPositionAt(edit.from), to = model.getPositionAt(edit.to);
  editor.pushUndoStop();
  if (editor.executeEdits('markdown-toolbar', [{range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column), text: edit.text, forceMoveMarkers: true}])) {
    const a = model.getPositionAt(edit.start), b = model.getPositionAt(edit.end);
    editor.setSelection(new monaco.Selection(a.lineNumber, a.column, b.lineNumber, b.column));
  }
  editor.pushUndoStop();
  editor.focus();
}
