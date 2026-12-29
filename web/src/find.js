import {indexPreview, visibleOffsets} from './find-preview.js';
import FindWorker from './find-worker.js?worker';
import {startFind} from './long-find.js';
import {compileReplacement, replacementParts, scalarMatches} from './find-replace.js';
import {requestPage} from './find-index.js';
import {isLargeDocument} from './document-size.js';

const byId = id => document.getElementById(id);
const runFind = options => startFind(FindWorker, options);

function matchesIn(text, pattern, offset = 0) {
  return Array.from(scalarMatches(text, pattern), match => ({
    start:offset + match.index, end:offset + match.index + match[0].length, match
  }));
}

// A short input can produce a large result, e.g. a zero-width match and a
// long template. Count expansions before building Monaco's list of edits.
function largeResult(model, hits, parts) {
  let length = model.getValueLength(), lines = model.getLineCount();
  const count = (text, direction) => {
    length += direction * text.length;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines += direction;
  };
  for (const hit of hits) count(hit.match[0], -1);
  for (const hit of hits) for (const part of parts(hit.match)) {
    if (isLargeDocument(length + part.length, lines)) return true;
    count(part, 1);
    if (isLargeDocument(length, lines)) return true;
  }
  return false;
}

export function setupFind({getEditor, getLayout, translate, getPages, getText, getSource, getPaged = () => null, isLarge, promote}) {
  const panel = byId('find-panel'), preview = byId('preview'), query = byId('find-query');
  const toggle = byId('toggle-replace'), row = byId('replace-row'), field = byId('replace-value');
  const openButton = byId('open-find'), count = byId('find-count');
  const prev = byId('find-prev'), next = byId('find-next');
  const one = byId('replace-one'), all = byId('replace-all');
  const caseButton = byId('find-case'), regexButton = byId('find-regex');
  const pressed = button => button.getAttribute('aria-pressed') === 'true';
  const canEdit = () => getLayout() !== 'preview' && !!getEditor() && !!getSource() === !!getPaged();
  let hits = [], current = 0, invalid = false;
  let spans = [], domIndex, previewCurrent = false;
  let decoration, decorationOwner, fallbackRange, pinnedTop, navigation = 0, revealing = false;
  let cancelSearch, cancelReplace, positions, longPattern, searchFailed, searchedSource, searchedVersion;
  const fresh = () => getSource() === searchedSource && searchedSource?.version === searchedVersion;
  const size = () => positions ? positions.count : hits.length;
  const hitAt = i => {
    if (!positions) return hits[i];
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
    count.textContent = invalid ? translate('invalidRegex') : searchFailed === 'findTooComplex' ? translate(searchFailed) :
      searchFailed ? '!' : cancelSearch || cancelReplace ? '…' :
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
    hits = [];
    invalid = false;
    if (query.value) {
      const source = pressed(regexButton) ? query.value : query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let pattern;
      try { pattern = new RegExp(source, pressed(caseButton) ? 'gmu' : 'gimu'); }
      catch { invalid = true; }
      longPattern = pattern;
      if (pattern && (searchedSource || isLarge()) && (canEdit() || previewCurrent)) {
        cancelSearch = runFind({
          getText, source:searchedSource, pattern, anchor, width:pressed(regexButton) ? 0 : query.value.length,
          finish(matches) {
            cancelSearch = null;
            if (!fresh()) { displayCount(); return; }
            positions = matches;
            current = matches.index;
            show(scroll);
          },
          fail(reason) { cancelSearch = null; searchFailed = reason; displayCount(); }
        });
      } else if (pattern && canEdit()) {
        hits = matchesIn(getText(), pattern);
      } else if (pattern && getLayout() === 'preview' && previewCurrent) {
        domIndex ||= indexPreview(preview);
        hits = domIndex.groups.filter(group => group.block !== preview || group.text.trim())
          .flatMap(group => matchesIn(group.text, pattern, group.start));
      }
    }
    current = Math.max(0, hits.findIndex(hit => hit.start >= anchor));
    show(scroll);
  }

  function move(direction) {
    if (!size() || cancelReplace || cancelSearch || !fresh()) return;
    const index = (current + direction + size()) % size();
    searchFailed = false;
    if (positions && !hitAt(index)) {
      cancelSearch = runFind({
        getText, source:searchedSource, pattern:longPattern, width:pressed(regexButton) ? 0 : query.value.length,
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
    hits = [];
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
    let paged = getPaged();
    if (!paged && promote && largeResult(editor.getModel(), replaceAll ? hits : [hit], replacementParts(template, regex))) {
      paged = promote();
      searchedSource = getSource();
      searchedVersion = searchedSource.version;
    }
    if (paged) {
      // A literal single match is already known exactly, even across windows.
      if (!replaceAll && !regex && template.length <= 65536) {
        if (paged.replace(hit.start, hit.end, template)) refresh({anchor:anchor(template.length), scroll:true});
        return;
      }
      const source = getSource(), version = source.version;
      const start = replaceAll ? 0 : hit.start, end = replaceAll ? source.length : hit.end;
      const sameEditor = () => !panel.hidden && !row.hidden && !byId('app').inert && canEdit() &&
        getEditor() === editor && getPaged() === paged && getSource() === source && value === query.value &&
        template === field.value && pressed(regexButton) === regex && pressed(caseButton) !== pattern.ignoreCase;
      searchFailed = false;
      const cancel = runFind({
        getText, source, pattern, width:regex ? 0 : value.length,
        replacement:{template, regex, hit:replaceAll ? null : {start,end}},
        beginReplace:() => paged.beginReplace(start,end),
        current:() => sameEditor() && pattern === longPattern,
        finish(length) {
          if (cancelReplace === cancel) cancelReplace = null;
          if (sameEditor() && source.version === version + 1) refresh({anchor:anchor(length), scroll:true});
          else displayCount();
        },
        fail(reason) { cancelReplace = null; searchFailed = reason; displayCount(); }
      });
      cancelReplace = cancel;
      displayCount();
      return;
    }

    const replacement = compileReplacement(template, regex);
    if (!replaceAll) {
      const text = replacement(hit.match);
      commit(editor, [{range:modelRange(hit), text, forceMoveMarkers:true}], anchor(text.length));
      return;
    }
    const edits = hits.map(hit => ({range:modelRange(hit), text:replacement(hit.match), forceMoveMarkers:true}));
    commit(editor, edits, 0);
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
