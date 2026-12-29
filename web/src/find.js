import {indexPreview, visibleOffsets} from './find-preview.js';
import FindWorker from './find-worker.js?worker';
import {startFind} from './long-find.js';
import {bufferedReplacement, scalarMatches} from './find-replace.js';
import {FindIndex, requestPage} from './find-index.js';

const byId = id => document.getElementById(id);
const runFind = options => startFind(FindWorker, options);

export function setupFind({getEditor, getLayout, translate, getPages, getText, getSource, getPaged = () => null, isLarge, promote}) {
  const panel = byId('find-panel'), preview = byId('preview'), query = byId('find-query');
  const toggle = byId('toggle-replace'), row = byId('replace-row'), field = byId('replace-value');
  const openButton = byId('open-find'), count = byId('find-count');
  const prev = byId('find-prev'), next = byId('find-next');
  const one = byId('replace-one'), all = byId('replace-all');
  const caseButton = byId('find-case'), regexButton = byId('find-regex');
  const pressed = button => button.getAttribute('aria-pressed') === 'true';
  const canEdit = () => getLayout() !== 'preview' && !!getEditor() && !!getSource() === !!getPaged();
  let current = 0, invalid = false, visible;
  let spans = [], domIndex, previewCurrent = false;
  let decoration, decorationOwner, fallbackRange, pinnedTop, navigation = 0, revealing = false;
  let cancelSearch, cancelReplace, pendingReplacement, positions, longPattern, searchFailed, searchedSource, searchedVersion;
  const fresh = () => getSource() === searchedSource && searchedSource?.version === searchedVersion;
  const size = () => positions?.count ?? 0;
  const hitAt = i => {
    if (!positions) return null;
    const offset = 2 * (i - positions.base);
    if (offset < 0 || offset >= positions.pairs.length) return null;
    return {start:positions.pairs[offset], end:positions.pairs[offset + 1]};
  };
  const active = () => current < size() && fresh() ? hitAt(current) : null;

  function clearHighlight() {
    window.CSS?.highlights?.delete('markdownre-find');
    if (fallbackRange) {
      const selection = window.getSelection();
      if (selection.rangeCount && selection.getRangeAt(0) === fallbackRange) selection.removeAllRanges();
      fallbackRange = null;
    }
  }

  function displayCount() {
    const error = byId('find-error');
    error.hidden = !searchFailed;
    error.textContent = searchFailed ? translate(searchFailed) : '';
    count.textContent = invalid ? translate('invalidRegex') : searchFailed ? '!' : cancelSearch || cancelReplace ? '…' :
      query.value ? `${size() ? current + 1 : 0} / ${size()}` : '';
    count.title = searchFailed ? translate(searchFailed) : '';
    count.classList.toggle('invalid', invalid || !!searchFailed);
    query.setAttribute('aria-invalid', String(invalid));
    prev.disabled = next.disabled = !size() || !!cancelReplace || !!cancelSearch;
    one.disabled = all.disabled = next.disabled || !canEdit() || row.hidden;
  }

  function previewMatch(scroll) {
    clearHighlight();
    const hit = active();
    if (!hit || getLayout() === 'editor' || !previewCurrent) return;
    const pages = getPages();
    let range, rect;
    if (pages) {
      range = pages.range(hit, scroll);
    } else {
      domIndex ||= indexPreview(preview);
      const offsets = getLayout() === 'preview' ? [hit.start, hit.end] : visibleOffsets(spans, hit.start, hit.end);
      range = offsets && domIndex.range(...offsets);
    }
    if (range) {
      if (window.CSS?.highlights && window.Highlight) {
        CSS.highlights.set('markdownre-find', new Highlight(range));
      } else {
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        fallbackRange = range;
      }
      if (scroll) {
        const pre = range.startContainer.parentElement.closest('pre');
        if (pre && pre.scrollWidth > pre.clientWidth) {
          pre.scrollLeft += range.getBoundingClientRect().left - pre.getBoundingClientRect().left - pre.clientWidth / 2;
        }
        rect = range.getBoundingClientRect();
      }
    } else if (scroll && canEdit() && !pages && !getPaged()) {
      // Markdown syntax, URLs and other source-only hits belong to their block.
      const line = getEditor().getModel().getPositionAt(hit.start).lineNumber;
      let target;
      for (const element of preview.querySelectorAll('[data-source-line]')) {
        if (Number(element.dataset.sourceLine) > line) break;
        target = element;
      }
      rect = target?.getBoundingClientRect();
    }
    if (rect) preview.scrollTop += rect.top - preview.getBoundingClientRect().top - (preview.clientHeight - Math.min(rect.height, 24)) / 2;
  }

  function modelRange(hit) {
    const model = getEditor().getModel();
    const from = model.getPositionAt(hit.start), to = model.getPositionAt(hit.end);
    return {startLineNumber:from.lineNumber, startColumn:from.column, endLineNumber:to.lineNumber, endColumn:to.column};
  }

  function mark(editor, range) {
    decoration?.clear();
    if (!range) return;
    if (decorationOwner !== editor) {
      decorationOwner = editor;
      decoration = editor.createDecorationsCollection();
    }
    decoration.set([{range, options:{className:'find-current'}}]);
  }
  function windowChanged() {
    // Scrolling loaded another local model. Keep the existing result list and
    // scroll position, and redraw a hit only if it falls inside that model.
    const hit = active(), paged = getPaged();
    if (!panel.hidden && canEdit() && paged) mark(getEditor(), hit && paged.range(hit.start, hit.end));
  }
  async function reveal(editor, paged, hit) {
    const id = navigation;
    const current = () => id === navigation && !panel.hidden && !byId('app').inert && canEdit() &&
      getEditor() === editor && getPaged() === paged && fresh();
    revealing = true;
    try {
      const range = await paged.reveal(hit.start, hit.end, current);
      if (!current() || !range) return;
      mark(editor, range);
      pinnedTop = editor.getScrollTop();
    } catch {
      if (current()) { searchFailed = 'documentFailed'; displayCount(); }
    } finally {
      if (id === navigation) revealing = false;
    }
  }
  function show(scroll) {
    navigation++;
    revealing = false;
    displayCount();
    pinnedTop = undefined;
    const hit = active();
    if (canEdit() && hit) {
      const editor = getEditor(), paged = getPaged();
      const range = paged ? paged.range(hit.start, hit.end) : modelRange(hit);
      mark(editor, range);
      if (scroll && paged) reveal(editor, paged, hit);
      else if (scroll) {
        editor.setSelection(range);
        editor.revealRangeInCenter(range, 1); // Monaco ScrollType.Immediate
        pinnedTop = editor.getScrollTop();
      }
    } else decoration?.clear();
    previewMatch(scroll);
  }

  function refresh({anchor = active()?.start ?? 0, scroll = false} = {}) {
    if (panel.hidden) return;
    stopReplacement();
    cancelSearch?.();
    cancelSearch = positions = longPattern = null;
    searchFailed = false;
    searchedSource = getSource();
    searchedVersion = searchedSource?.version;
    visible = null;
    invalid = false;
    if (query.value) {
      const source = pressed(regexButton) ? query.value : query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let pattern;
      try { pattern = new RegExp(source, pressed(caseButton) ? 'gmu' : 'gimu'); }
      catch { invalid = true; }
      longPattern = pattern;
      const long = searchedSource || isLarge();
      const editable = canEdit();
      if (!long && !editable && previewCurrent) {
        domIndex ||= indexPreview(preview);
        const groups = domIndex.groups.filter(group => group.block !== preview || group.text.trim());
        visible = {length:domIndex.length, read:domIndex.read, blocks:groups.map(g => [g.start,g.text.length])};
      }
      if (pattern && (long || pressed(regexButton)) && (editable || previewCurrent)) {
        cancelSearch = runFind({
          getText, source:searchedSource, preview:visible, pattern, anchor, width:pressed(regexButton) ? 0 : query.value.length,
          finish(matches) {
            cancelSearch = null;
            if (!fresh()) { displayCount(); return; }
            positions = matches;
            current = matches.index;
            show(scroll);
          },
          fail(reason) { cancelSearch = null; searchFailed = reason; displayCount(); }
        });
      } else if (pattern && (editable || visible)) {
        // Short literal searches stay instant. Use the same compact result
        // index, without retaining RegExpMatchArrays or their source text.
        const index = new FindIndex(anchor);
        function scan(text, offset) {
          for (const match of scalarMatches(text,pattern)) {
            const start = offset + match.index;
            index.record(start,start + match[0].length);
          }
        }
        if (editable) scan(getText(),0);
        else for (const group of domIndex.groups) {
          if (group.block !== preview || group.text.trim()) scan(group.text,group.start);
        }
        positions = index.result();
      }
    }
    current = positions?.index ?? 0;
    show(scroll);
  }

  function move(direction) {
    if (!size() || cancelReplace || cancelSearch || !fresh()) return;
    const index = (current + direction + size()) % size();
    searchFailed = false;
    if (positions && !hitAt(index)) {
      cancelSearch = runFind({
        getText, source:searchedSource, preview:visible, pattern:longPattern, width:pressed(regexButton) ? 0 : query.value.length,
        page:requestPage(index, positions),
        finish(page) {
          cancelSearch = null;
          if (!fresh()) { displayCount(); return; }
          Object.assign(positions, page);
          current = index;
          show(true);
        },
        fail(reason) { cancelSearch = null; searchFailed = reason; displayCount(); }
      });
      displayCount();
      return;
    }
    current = index;
    show(true);
  }
  function setExpanded(expanded) {
    row.hidden = !expanded || !canEdit();
    if (row.hidden) stopReplacement();
    toggle.setAttribute('aria-expanded', String(!row.hidden));
    displayCount();
  }
  function layoutChanged() {
    toggle.hidden = getLayout() === 'preview';
    toggle.disabled = !canEdit();
    if (toggle.hidden) {
      if (row.contains(document.activeElement) || document.activeElement === toggle) query.focus();
      setExpanded(false);
    }
    refresh({scroll:true});
  }
  function open() {
    openButton.setAttribute('aria-expanded', 'true');
    panel.hidden = false;
    layoutChanged();
    query.focus();
    query.select();
  }
  function close(restoreFocus = true) {
    navigation++;
    revealing = false;
    stopReplacement();
    cancelSearch?.();
    cancelSearch = positions = longPattern = null;
    panel.hidden = true;
    searchedSource = searchedVersion = undefined;
    openButton.setAttribute('aria-expanded', 'false');
    clearHighlight();
    decoration?.clear();
    decoration = decorationOwner = null;
    pinnedTop = undefined;
    visible = null;
    domIndex = null;
    if (restoreFocus) {
      if (canEdit()) getEditor().focus(); else preview.focus({preventScroll:true});
    }
  }

  function stopReplacement() {
    if (!cancelReplace) return;
    cancelReplace();
    cancelReplace = null;
    displayCount();
  }

  function commit(editor, edits, anchor) {
    editor.pushUndoStop();
    editor.executeEdits('find-replace', edits);
    editor.pushUndoStop();
    refresh({anchor, scroll:true});
  }

  function replace(replaceAll) {
    if (cancelReplace || cancelSearch || !canEdit() || panel.hidden || row.hidden || byId('app').inert || !active()) return;
    const editor = getEditor(), hit = active(), pattern = longPattern;
    const regex = pressed(regexButton), template = field.value, value = query.value;
    const anchor = length => replaceAll ? 0 : hit.start + length + (hit.start === hit.end ? 1 : 0);
    let paged = getPaged(), source = getSource(), version = source?.version;
    if (paged && !replaceAll && !regex && template.length <= 65536) {
      if (paged.replace(hit.start, hit.end, template)) refresh({anchor:anchor(template.length), scroll:true});
      return;
    }
    const model = editor.getModel();
    const start = replaceAll ? 0 : hit.start;
    const end = replaceAll ? source?.length ?? model.getValueLength() : hit.end;
    function beginReplace() {
      if (paged) return paged.beginReplace(start,end);
      const range = modelRange({start,end});
      return bufferedReplacement(model.getValueLength() - (end - start),
        model.getLineCount() - (range.endLineNumber - range.startLineNumber),
        text => commit(editor, [{range, text, forceMoveMarkers:true}], anchor(text.length)),
        () => {
          paged = promote();
          searchedSource = source = getSource();
          searchedVersion = version = source.version;
          return paged.beginReplace(start,end);
        });
    }
    // Native close freezes new input while waiting for edits that have
    // already started. The freeze itself must not discard this replacement.
    const sameEditor = () => !panel.hidden && !row.hidden && canEdit() &&
      getEditor() === editor && getPaged() === paged && getSource() === source && value === query.value &&
      template === field.value && pressed(regexButton) === regex && pressed(caseButton) !== pattern.ignoreCase;
    searchFailed = false;
    let resolve;
    const pending = pendingReplacement = new Promise(done => { resolve = done; });
    const cancel = runFind({
      getText, source, pattern, width:regex ? 0 : value.length,
      replacement:{template, regex, hit:replaceAll ? null : {start,end}},
      beginReplace, current:() => sameEditor() && pattern === longPattern,
      settled(success) {
        if (pendingReplacement === pending) pendingReplacement = null;
        resolve(success);
      },
      finish(length) {
        if (cancelReplace === cancel) cancelReplace = null;
        if (source && sameEditor() && source.version === version + 1) refresh({anchor:anchor(length), scroll:true});
        else displayCount();
      },
      fail(reason) { cancelReplace = null; searchFailed = reason; displayCount(); }
    });
    cancelReplace = cancel;
    displayCount();
  }

  field.oninput = stopReplacement;
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopReplacement(); });
  openButton.onclick = open;
  byId('find-close').onclick = () => close();
  toggle.onclick = () => { setExpanded(row.hidden); (row.hidden ? query : field).focus(); };
  query.oninput = () => refresh({anchor:0, scroll:true});
  for (const button of [caseButton, regexButton]) button.onclick = () => {
    button.setAttribute('aria-pressed', String(!pressed(button)));
    refresh({anchor:0, scroll:true});
    query.focus();
  };
  prev.onclick = () => move(-1);
  next.onclick = () => move(1);
  one.onclick = () => replace(false);
  all.onclick = () => replace(true);
  document.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault(); event.stopPropagation(); open();
    } else if (!panel.hidden && event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); close();
    } else if (event.key === 'Enter' && (event.target === query || event.target === field)) {
      event.preventDefault();
      if (event.target === field && !event.shiftKey) replace(false); else move(event.shiftKey ? -1 : 1);
    }
  }, true);

  return {
    open, close, layoutChanged, displayCount, windowChanged,
    get pendingReplacement() { return pendingReplacement; },
    contentChanged() { previewCurrent = false; refresh(); },
    previewHidden() {
      clearHighlight();
      previewCurrent = false;
      domIndex = null;
      spans = [];
    },
    pageRendered(number) {
      if (!panel.hidden && getPages()?.containsHit(number, active())) previewMatch(true);
    },
    rendered(newSpans) {
      spans = newSpans;
      domIndex = null;
      previewCurrent = true;
      if (panel.hidden) return;
      if (getLayout() === 'preview') refresh({scroll:true});
      else previewMatch(revealing || pinnedTop !== undefined);
    },
    ownsPreviewScroll() {
      return revealing || (pinnedTop !== undefined && getEditor()?.getScrollTop() === pinnedTop);
    },
    editorScrolled() {
      if (getEditor()?.getScrollTop() !== pinnedTop) pinnedTop = undefined;
    }
  };
}
