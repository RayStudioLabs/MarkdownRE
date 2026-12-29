import {setupTabs} from './tabs.js';
import {loadTranslations, resolveLanguage, translate} from './i18n.js';
import {setupFind} from './find.js';
import {createPreview, printablePreview} from './preview.js';
import {isLargeDocument, isLargeText} from './document-size.js';
import {documentSource} from './document-source.js';
import {firstWindow, PagedEditor} from './paged-editor.js';
import {EditorWindow} from './editor-rows.js';
import {pagedInput} from './paged-input.js';
import {setupOutline} from './outline.js';
import {themes, normalizeTheme} from './themes.js';
import {renderIcons} from './icons.js';
import './style.css';

await loadTranslations();
let language = resolveLanguage(window.__markdownREInitialLanguage, navigator.languages);
const t = key => translate(language, key);
renderIcons();
const $ = (s) => document.querySelector(s);
const bridge = (type, data = {}) => {
  const message = {type, ...data};
  if (window.desktopBridge) window.desktopBridge.postMessage(message);
  else window.webkit?.messageHandlers?.app?.postMessage(message);
};
const tabs = setupTabs(bridge, t);
if (window.desktopBridge && new URLSearchParams(location.search).has('start')) {
  $('#app').hidden = true;
  $('#start-page').hidden = false;
  $('#start-open').onclick = () => bridge('openDocument');
  $('#start-new').onclick = () => bridge('newDocument');
}
function applyLanguage(value) {
  language = resolveLanguage(value, navigator.languages);
  document.documentElement.lang = language;
  for (const element of document.querySelectorAll('[data-i18n]')) {
    const text = t(element.dataset.i18n);
    if (element.hasAttribute('aria-label')) element.setAttribute('aria-label', text);
    if (element.hasAttribute('placeholder')) element.placeholder = text;
    if (element.hasAttribute('title')) element.title = text;
  }
  for (const element of document.querySelectorAll('[data-i18n-text]')) element.textContent = t(element.dataset.i18nText);
  tabs.translate();
  updateOutlineUntitled();
  find.displayCount();
  const mac = !window.desktopBridge || window.desktopBridge.platform === 'darwin';
  for (const [id, shortcut] of Object.entries(mac ? {'open-find':'⌘F','open-file':'⌘O','save-file':'⌘S',undo:'⌘Z',redo:'⇧⌘Z / ⌘Y'} : {'open-find':'Ctrl+F','open-file':'Ctrl+O','save-file':'Ctrl+S',undo:'Ctrl+Z',redo:'Ctrl+Shift+Z / Ctrl+Y'})) {
    const button = document.getElementById(id); button.title += ` (${shortcut})`;
  }
}
const initialTheme = normalizeTheme(window.__markdownREInitialTheme);
const state = {layout:'preview', theme:initialTheme, horizontal:0.5, vertical:0.5, base:'', text:'', source:null, length:0, large:false, outlineOpen:false};
let paged = null, editor = null, editorModule = null, editorPromise = null;
let changing = false, syncFrame = 0, smallSnapshot;

// A disk document owns the complete text. Its Monaco model is always local
// and must never be used as the content of a save or a full-text operation.
const getText = () => {
  if (state.source) throw new Error(t('documentFailed'));
  return editor ? editor.getValue() : state.text;
};
const getSource = () => state.source;
const snapshot = () => state.source ? state.source.snapshot() : getText();
function getRange(start, end) {
  if (!editor) return state.text.slice(start, end);
  const model = editor.getModel();
  const a = model.getPositionAt(start), b = model.getPositionAt(end);
  return model.getValueInRange({startLineNumber:a.lineNumber, startColumn:a.column, endLineNumber:b.lineNumber, endColumn:b.column});
}
const outline = setupOutline($('#preview'), $('#outline-list'), $('#outline-empty'), t,
  () => state.outlineOpen && state.layout !== 'editor');
const preview = createPreview({
  element:$('#preview'), getText, getRange, getSource, getBase:() => state.base,
  onReady(spans, pages) {
    outline.rebuild(pages);
    find.rendered(spans);
    schedulePreviewSync();
  },
  onPage:number => { find.pageRendered(number); outline.schedule(); },
  onError:error => t('renderFailed') + ': ' + error.message
});
const find = setupFind({getEditor:() => editor, getLayout:() => state.layout, translate:t,
  getPages:() => preview.pages, getText, getSource, getPaged:() => paged, isLarge:() => state.large || !!state.source});
applyLanguage(language);

function updateHistoryButtons() {
  const model = editor?.getModel();
  $('#undo').disabled = paged ? !paged.book.undo.length || !!paged.source.error : !model?.canUndo();
  $('#redo').disabled = paged ? !paged.book.redo.length || !!paged.source.error : !model?.canRedo();
}
function updateHistoryAfterChange() { requestAnimationFrame(updateHistoryButtons); }
let formatFrame = 0;
function updateFormatButtons() {
  if (formatFrame) return;
  formatFrame = requestAnimationFrame(() => {
    formatFrame = 0;
    const active = editor && editorModule && !paged?.contextPending ? editorModule.getActiveMarkdown(editor) : new Set();
    const available = !editor || ((!paged || paged.canFormat) && editorModule.canFormatSelection(editor));
    for (const button of document.querySelectorAll('[data-markdown]')) {
      button.disabled = !available;
      const pressed = active.has(button.dataset.markdown);
      button.classList.toggle('active', pressed);
      button.setAttribute('aria-pressed', String(pressed));
    }
  });
}
$('#open-file').onclick = () => bridge('openDocument');
const reloadButton = $('#reload-file');
reloadButton.onclick = () => {
  if (reloadButton.disabled) return;
  // Keep the buffer the user is confirming stable while the native dialog
  // and disk read are pending. Native messages still reach this window.
  $('#app').inert = true;
  reloadButton.disabled = true;
  bridge('reloadDocument', {previewOnly:state.layout === 'preview' && !editorPromise});
};
function splitTyping() {
  if (state.source) state.source.book.typing = null;
}
$('#save-file').onclick = () => {
  splitTyping();
  bridge('saveDocument');
};
for (const command of ['undo', 'redo']) {
  $(`#${command}`).onclick = () => {
    if (!editor) return;
    editor.focus();
    if (paged) paged.command(command);
    else editor.trigger('toolbar', command, null);
    updateHistoryAfterChange();
  };
}
updateHistoryButtons();

function updateOutlineUntitled() {
  for (const entry of document.querySelectorAll('.outline-entry[data-empty]')) entry.textContent = t('outlineUntitled');
}
function applyOutline() {
  const open = state.outlineOpen && state.layout !== 'editor';
  $('#outline-panel').hidden = !open;
  $('#outline-splitter').hidden = !open;
  const toggle = $('#outline-toggle');
  toggle.disabled = state.layout === 'editor';
  toggle.classList.toggle('active', open);
  toggle.setAttribute('aria-expanded', String(open));
  outline.schedule();
  schedulePreviewSync();
}
$('#outline-toggle').onclick = () => { state.outlineOpen = !state.outlineOpen; applyOutline(); };
$('#outline-close').onclick = () => { state.outlineOpen = false; applyOutline(); $('#outline-toggle').focus(); };
$('#outline-panel').addEventListener('keydown', event => {
  if (event.key === 'Escape') { state.outlineOpen = false; applyOutline(); $('#outline-toggle').focus(); }
});
const outlineSplitter = $('#outline-splitter');
const outlinePane = $('#preview-pane');
const outlinePanel = $('#outline-panel');
function outlineWidthLimits() {
  const max = Math.min(480, Math.max(0, outlinePane.clientWidth * 0.6));
  return {min:Math.min(160, max), max};
}
function resizeOutline(width) {
  const {min, max} = outlineWidthLimits();
  outlinePane.style.setProperty('--outline-width', `${Math.max(min, Math.min(max, width))}px`);
  schedulePreviewSync();
}
const outlineObserver = new ResizeObserver(() => {
  if (outlinePanel.hidden) return;
  const {min, max} = outlineWidthLimits();
  outlineSplitter.setAttribute('aria-valuemin', String(Math.round(min)));
  outlineSplitter.setAttribute('aria-valuemax', String(Math.round(max)));
  outlineSplitter.setAttribute('aria-valuenow', String(Math.round(outlinePanel.getBoundingClientRect().width)));
});
outlineObserver.observe(outlinePanel);
outlineObserver.observe(outlinePane);
let outlineDrag;
outlineSplitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  event.preventDefault();
  outlineDrag = {x:event.clientX, width:outlinePanel.getBoundingClientRect().width};
  outlineSplitter.setPointerCapture(event.pointerId);
});
outlineSplitter.addEventListener('pointermove', event => {
  if (outlineDrag && outlineSplitter.hasPointerCapture(event.pointerId)) resizeOutline(outlineDrag.width + event.clientX - outlineDrag.x);
});
outlineSplitter.addEventListener('lostpointercapture', () => { outlineDrag = null; });
outlineSplitter.addEventListener('keydown', event => {
  const {min, max} = outlineWidthLimits();
  const width = outlinePanel.getBoundingClientRect().width;
  const next = {ArrowLeft:width - 16, ArrowRight:width + 16, Home:min, End:max}[event.key];
  if (next !== undefined) { event.preventDefault(); resizeOutline(next); }
  else if (event.key === 'Escape') { state.outlineOpen = false; applyOutline(); $('#outline-toggle').focus(); }
});


function schedulePreviewSync() {
  if (!editor || (state.layout !== 'horizontal' && state.layout !== 'vertical') || syncFrame) return;
  syncFrame = requestAnimationFrame(() => {
    syncFrame = 0;
    if (!find.ownsPreviewScroll() && editor && (state.layout === 'horizontal' || state.layout === 'vertical')) preview.sync(editor, paged?.visibleLine);
  });
}
$('#preview').addEventListener('load', event => { if (event.target instanceof HTMLImageElement) schedulePreviewSync(); }, true);

let draftNumber = 0;
function diskError(error) {
  const notice = $('#source-failure');
  notice.hidden = !error;
  $('#source-message').textContent = error?.message || error || '';
  $('#source-retry').disabled = !!state.source?.error && !state.source.canRetry;
  $('#save-file').disabled = !!state.source?.error;
  editor?.updateOptions({readOnly:!!state.source?.error || !!paged?.busy});
  if (!error) {
    if (paged) paged.reloadAt(paged.head);
    else if (!editor && state.layout !== 'preview') ensureEditor().catch(() => {});
    refreshPreview();
  }
}
$('#source-retry').onclick = () => {
  if (state.source?.error) {
    $('#source-retry').disabled = true;
    state.source.retry();
  } else diskError(null);
};
function makeDraft(text) {
  smallSnapshot = null;
  const source = documentSource({id:'edit-' + Date.now() + '-' + ++draftNumber, length:text.length, promote:true},
    bridge, () => t('documentFailed'), diskError);
  source.book.scan(text,0);
  state.source = source;
  state.text = '';
  $('#preview').dataset.source = 'disk';
  return source;
}
let limitNotice;
function attach(source) {
  paged = new PagedEditor(editor, source, editorModule, $('#editor'), {
    changed(edits) {
      setSize(source.length, isLargeDocument(source.length, source.book.lines));
      updateHistoryButtons();
      updateFormatButtons();
      find.contentChanged();
      refreshPreview(edits);
      schedulePreviewSync();
      input.focus();
    },
    windowChanged() {
      find.windowChanged();
      updateFormatButtons();
      schedulePreviewSync();
    },
    limited() {
      const notice = $('#source-limit');
      notice.hidden = false;
      clearTimeout(limitNotice);
      limitNotice = setTimeout(() => { notice.hidden = true; }, 4000);
    },
    failed:diskError, focus:input.focus
  });
  return paged;
}
function promoteEditor(original = editor.getValue()) {
  const source = makeDraft(original);
  const page = attach(source);
  page.window = new EditorWindow(0, source.book.lines - 1, 0, original);
  return page;
}
const input = pagedInput({getEditor:() => editor, getPaged:() => paged, bridge,
  editing:() => state.layout !== 'preview' && !$('#app').inert, promote:promoteEditor});

async function prepareEditor() {
  const module = await import('./editor.js');
  editorModule = module;
  for (;;) {
    if (state.large && !state.source) {
      // A file below the native byte threshold can still have many lines.
      makeDraft(state.text).promote();
      refreshPreview();
    }
    const source = state.source;
    let frame;
    if (source) {
      try { frame = await firstWindow(source); }
      catch (error) { if (source !== state.source) continue; throw error; }
      if (source !== state.source) continue;
    }
    $('#editor').replaceChildren();
    editor = module.createEditor($('#editor'), themes[state.theme], frame ? frame.window.text : state.text);
    state.text = '';
    if (frame) attach(source).mount(frame);
    else smallSnapshot = editor.getModel().createSnapshot();
    return editor;
  }
}
function ensureEditor() {
  if (!editorPromise) {
    editorPromise = prepareEditor().then(() => {
      editor.onDidScrollChange(event => { if (event.scrollTopChanged) { find.editorScrolled(); schedulePreviewSync(); } });
      editor.onDidLayoutChange(schedulePreviewSync);
      editor.onDidChangeCursorSelection(updateFormatButtons);
      // Listen at the model boundary. The editor's view can deliver a burst
      // of events after the model has already advanced to its final length.
      const model = editor.getModel();
      model.onDidChangeContent(event => {
        updateHistoryAfterChange();
        updateFormatButtons();
        if (changing) return;
        if (paged) { paged.modelChanged(event); return; }
        if (state.source) return;
        const beforeLength = state.length;
        const length = model.getValueLength();
        if (isLargeDocument(length, model.getLineCount())) {
          // Pasting is intercepted before Monaco, but typing Enter or using
          // Replace All can cross the threshold too. Consume the pre-edit
          // snapshot only once, so the transition itself remains undoable.
          const parts = [];
          for (let part; (part = smallSnapshot.read()) !== null;) parts.push(part);
          const page = promoteEditor(parts.join(''));
          const first = event.changes.at(-1);
          page.anchor = page.head = first.rangeOffset + first.rangeLength;
          page.needsReflow = true;
          page.modelChanged(event);
          return;
        }
        smallSnapshot = model.createSnapshot();
        setSize(length, false);
        // Monaco supplies non-overlapping edits in descending UTF-16 order.
        // Very large replace-all operations are cheaper as a single snapshot.
        const edits = event.isFlush || event.isEolChange || event.changes.length > 512 ? null :
          event.changes.map(({rangeOffset, rangeLength, text}) => ({rangeOffset, rangeLength, text}));
        if (edits) bridge('changed', {changes:edits, beforeLength, length:state.length});
        else bridge('changed', {text:getText()});
        find.contentChanged();
        refreshPreview(edits);
      });
      updateHistoryButtons();
      updateFormatButtons();
      if (state.layout !== 'preview') { editor.layout(); schedulePreviewSync(); }
      find.layoutChanged();
      return editor;
    }).catch(error => {
      editorPromise = null;
      if (state.source) diskError(error);
      $('#editor').textContent = `${t('loadEditorFailed')}: ${error.message}`;
      throw error;
    });
  }
  return editorPromise;
}

function setSize(length, large) {
  state.length = length;
  if (state.large === large) return;
  state.large = large;
  $('#large-document').hidden = !large;
  if (editor) editorModule.updateEditorSize(editor, large || !!state.source);
}
function releaseSource() {
  smallSnapshot = null;
  paged?.dispose();
  paged = null;
  state.source?.close();
  state.source = null;
  input.focus();
  $('#source-failure').hidden = true;
  $('#source-limit').hidden = true;
  $('#save-file').disabled = false;
}
function disposeEditor() {
  if (!editor) return;
  editor.dispose();
  editor = editorPromise = null;
}
function setDiskSource(metadata) {
  releaseSource();
  disposeEditor();
  state.source = documentSource(metadata, bridge, () => t('documentFailed'), diskError);
  state.text = '';
  setSize(metadata.length, true);
  $('#preview').dataset.source = 'disk';
}
function setSource(text, preserveSelection = false) {
  // A paged selection is local to the old projection. Reusing its model or
  // scroll offset for a newly loaded small file would move the caret at random.
  const wasPaged = !!paged;
  releaseSource();
  delete $('#preview').dataset.source;
  const large = isLargeText(text);
  if (large || wasPaged) disposeEditor();
  setSize(text.length, large);
  if (editor) editorModule.updateEditorSize(editor, state.large);
  if (!editor) { state.text = text; return; }
  const selection = preserveSelection && editor.getSelection(), scrollTop = editor.getScrollTop();
  changing = true;
  try {
    editorModule.setEditorText(editor, text);
    smallSnapshot = editor.getModel().createSnapshot();
    if (selection) { editor.setSelection(selection); editor.setScrollTop(scrollTop); }
  } finally { changing = false; }
}
function refreshPreview(edits) {
  if (state.layout === 'editor') return;
  preview.update({length:state.length, large:state.large || !!state.source, edits, immediate:edits === undefined});
}

// Wait for the current unsaved editor contents, images, and math fonts before printing.
window.preparePDFExport = async (forPrint = false) => {
  const content = await printablePreview(await snapshot(), state.large, state.base);
  await Promise.all(Array.from(content.querySelectorAll('img'), image => {
    if (image.complete) return Promise.resolve();
    return new Promise(resolve => {
      image.addEventListener('load', resolve, {once:true});
      image.addEventListener('error', resolve, {once:true});
      setTimeout(resolve, 10000);
    });
  }));
  if (document.fonts?.ready) await document.fonts.ready;
  if (forPrint) {
    document.querySelector('#pdf-export-root')?.remove();
    const root = document.createElement('div');
    root.id = 'pdf-export-root';
    const preview = $('#preview').cloneNode(false);
    root.appendChild(preview);
    const stack = [{level: 0, node: preview}];
    for (const child of content.childNodes) {
      const copy = child.cloneNode(true);
      if (copy.nodeType === Node.ELEMENT_NODE && /^H[1-6]$/.test(copy.tagName)) {
        const level = Number(copy.tagName[1]);
        while (stack.length > 1 && stack.at(-1).level >= level) stack.pop();
        const section = document.createElement('section');
        section.className = 'pdf-section';
        stack.at(-1).node.appendChild(section);
        stack.push({level, node: section});
      }
      stack.at(-1).node.appendChild(copy);
    }
    // Treat a parent heading, its introduction and its first subsection as
    // one opening unit when it fits, rather than leaving the parent isolated.
    for (const section of Array.from(preview.querySelectorAll('.pdf-section')).reverse()) {
      const firstNested = Array.from(section.children).find(child => child.classList.contains('pdf-section'));
      if (!firstNested) continue;
      const intro = document.createElement('div');
      intro.className = 'pdf-section-intro';
      section.insertBefore(intro, section.firstChild);
      while (intro.nextSibling && intro.nextSibling !== firstNested) intro.appendChild(intro.nextSibling);
      intro.lastElementChild?.classList.add('pdf-keep-next');
      intro.appendChild(firstNested);
    }
    // Measure at the A4 printable width. Oversized sections must remain
    // splittable, otherwise Chromium can ignore keep-together rules inside.
    root.style.cssText = 'display:block;position:fixed;left:-10000px;top:0;width:calc(210mm - 1.34in)';
    preview.style.cssText = 'padding:0;overflow:visible;height:auto';
    document.body.appendChild(root);
    await Promise.all(Array.from(root.querySelectorAll('img'), image => image.complete ? Promise.resolve() :
      Promise.race([new Promise(resolve => { image.addEventListener('load', resolve, {once:true}); image.addEventListener('error', resolve, {once:true}); }), new Promise(resolve => setTimeout(resolve, 10000))])));
    const measure = document.createElement('div');
    measure.style.height = 'calc(297mm - 1.34in)';
    root.appendChild(measure);
    const pageHeight = measure.getBoundingClientRect().height;
    measure.remove();
    for (const block of root.querySelectorAll('.pdf-section, .pdf-section-intro')) {
      block.classList.toggle('pdf-large', block.getBoundingClientRect().height > pageHeight);
    }
    root.removeAttribute('style');
    preview.removeAttribute('style');
  }
  const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'), link => `<link rel="stylesheet" href="${link.href}">`).join('');
  return `<!doctype html><html><head><meta charset="utf-8">${links}<style>
    :root { color-scheme: light; --background:#fff; --foreground:#222; --surface:#f2f2f2; --accent:#1769aa; --border:#aaa;
      --syntax-green:#286b32; --syntax-cyan:#087c83; --syntax-blue:#2358a3; --syntax-yellow:#805e00; --syntax-orange:#a14909; --syntax-red:#aa2525; }
    html, body { height:auto; margin:0; background:#fff; color:#222; }
    #preview { display:block; height:auto; overflow:visible; padding:0; }
    #preview pre { white-space:pre-wrap; overflow-wrap:anywhere; }
  </style></head><body><main id="preview">${content.innerHTML}</main></body></html>`;
};
window.finishPDFExport = () => document.querySelector('#pdf-export-root')?.remove();

function applyLayout(layout) {
  const previous = state.layout;
  state.layout=layout;
  if (previous !== layout && !window.desktopBridge) bridge('editorActive', {active:layout !== 'preview'});
  if (layout === 'editor' && previous !== 'editor') {
    preview.hide();
    outline.rebuild(null);
    find.previewHidden();
  } else if (layout !== 'editor' && previous === 'editor') refreshPreview();
  $('#edit-actions').hidden = layout === 'preview';
  $('#markdown-actions').hidden = layout === 'preview';
  const workspace=$('#workspace'); workspace.dataset.layout=layout;
  workspace.style.setProperty('--ratio', `${(layout==='vertical'?state.vertical:state.horizontal)*100}%`);
  applyOutline();
  document.querySelectorAll('[data-layout]').forEach(button => { const active = button.dataset.layout === layout; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
  if (layout !== 'preview') {
    ensureEditor().then(instance => { if (state.layout !== 'preview') { instance.layout(); schedulePreviewSync(); } }).catch(() => {});
  }
  if (editor) editor.layout();
  input.focus();
  find.layoutChanged();
  schedulePreviewSync();
}
function applyTheme(value) {
  const id = normalizeTheme(value);
  const theme = themes[id];
  state.theme = id;
  document.documentElement.dataset.theme = theme.dark ? 'dark' : 'light';
  for (const key of ['background', 'foreground', 'accent', 'surface', 'muted', 'border']) document.documentElement.style.setProperty(`--${key}`, theme[key]);
  for (const [key, color] of Object.entries(theme.syntax)) document.documentElement.style.setProperty(`--syntax-${key}`, color);
  if (editorModule) editorModule.setEditorTheme(theme);
  document.querySelectorAll('[data-theme-choice]').forEach(button => button.setAttribute('aria-checked', String(button.dataset.themeChoice === id)));
}
for (const button of document.querySelectorAll('[data-layout]')) button.onclick=()=>{applyLayout(button.dataset.layout);bridge('layout',{layout:state.layout});};
for (const button of document.querySelectorAll('[data-markdown]')) button.onclick=()=>{
  if (state.layout === 'preview') return;
  ensureEditor().then(instance => { if (state.layout !== 'preview' && (!paged || paged.canFormat)) editorModule.insertMarkdown(instance, button.dataset.markdown, Object.fromEntries(['tableHeader','tableContent','imageDescription','imageUrl','linkText'].map(key => [key, t(key)])));  }).catch(() => {});
};
const themeButton = $('#theme');
const themeMenu = $('#theme-menu');
function closeThemeMenu() { themeMenu.hidden = true; themeButton.setAttribute('aria-expanded', 'false'); }
themeButton.onclick = () => { themeMenu.hidden = !themeMenu.hidden; themeButton.setAttribute('aria-expanded', String(!themeMenu.hidden)); };
for (const button of themeMenu.querySelectorAll('[data-theme-choice]')) button.onclick = () => { applyTheme(button.dataset.themeChoice); bridge('theme', {theme: state.theme}); closeThemeMenu(); themeButton.focus(); };
document.addEventListener('click', event => { if (!event.target.closest('.theme-picker')) closeThemeMenu(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !themeMenu.hidden) { closeThemeMenu(); themeButton.focus(); } });
const splitter=$('#splitter'); splitter.addEventListener('pointerdown',event=>{event.preventDefault();splitter.setPointerCapture(event.pointerId);});
splitter.addEventListener('pointermove',event=>{
  if(!splitter.hasPointerCapture(event.pointerId)) return;
  const rect=$('#workspace').getBoundingClientRect(); const v=state.layout==='vertical';
  const ratio=Math.max(0.15,Math.min(0.85,v?(event.clientY-rect.top)/rect.height:(event.clientX-rect.left)/rect.width));
  state[v?'vertical':'horizontal']=ratio; $('#workspace').style.setProperty('--ratio',`${ratio*100}%`); editor?.layout();
});
splitter.addEventListener('pointerup',()=>bridge('ratios',{horizontal:state.horizontal,vertical:state.vertical}));
$('#preview').addEventListener('click',event=>{const link=event.target.closest('a');if(link){const href=link.getAttribute('href');if(href && !href.startsWith('#')) {event.preventDefault();bridge('openLink',{href});}}});
window.receiveNative = (message) => {
  if (message.type === 'sourceRange' || message.type === 'sourceEdited' || message.type === 'sourceCopied') {
    state.source?.receive(message);
    return;
  }
  if ((message.type === 'sourceSaved' || message.type === 'documentBase') && state.source &&
      message.sourceId === state.source.id && message.version === state.source.version) {
    splitTyping();
  }
  if(message.type==='tabs') tabs.update(message);
  if(message.type==='tabTarget') tabs.highlight(message.show);
  if(message.type==='find') find.open();
  if(message.type==='document') {
    reloadButton.disabled = !message.hasFile;
    find.close(false);
    find.contentChanged();
    state.base = message.base || '';
    if (message.source) setDiskSource(message.source);
    else setSource(message.text || '');
    const wasHidden = state.layout === 'editor';
    applyLayout('preview');
    if (!wasHidden) refreshPreview();
    // The lightweight toolbar is now ready; document rendering continues independently.
    bridge('displayReady');
  }
  if (message.type === 'reloadFinished') {
    $('#app').inert = false;
    reloadButton.disabled = !message.hasFile;
    reloadButton.focus({preventScroll:true});
    if (message.source) {
      setDiskSource(message.source);
      if (state.layout !== 'preview') ensureEditor().catch(() => {});
      find.contentChanged();
      refreshPreview();
    } else if (typeof message.text === 'string') {
      if (state.source || getText() !== message.text) {
        setSource(message.text, true);
        if (!editor && state.layout !== 'preview') ensureEditor().catch(() => {});
        find.contentChanged();
      }
      refreshPreview();
    }
  }
  if (message.type === 'edit' && !$('#app').inert && ['undo','redo','copy','cut','selectAll'].includes(message.command)) {
    input.nativeEdit(message.command);
    updateHistoryAfterChange();
  }
  if (message.type === 'documentBase') {
    reloadButton.disabled = false;
    if (state.base !== message.base) { state.base = message.base || ''; refreshPreview(); }
  }
  if(message.type==='preferences') {applyLanguage(message.language);state.horizontal=message.horizontal || 0.5;state.vertical=message.vertical || 0.5;applyTheme(message.theme);applyLayout(state.layout);}
  if(message.type==='language') applyLanguage(message.language);
  if(message.type==='theme') applyTheme(message.theme);
  if(message.type==='layout' && !$('#app').inert) applyLayout(message.layout);
  if (message.type === 'requestContent') {
    splitTyping();
    if (state.source) bridge('content', {sourceId:state.source.id, version:state.source.version, action:message.action});
    else bridge('content', {text:getText(), action:message.action});
  }
  if (message.type === 'requestResync' && !state.source) bridge('changed', {text:getText()});
};
window.desktopBridge?.onMessage(message => window.receiveNative(message));
applyTheme(initialTheme); applyLayout('preview'); bridge('ready');
