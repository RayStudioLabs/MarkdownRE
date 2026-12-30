import './tabs.css';

export function setupTabs(bridge, t) {
  const bar = document.querySelector('#tab-bar');
  const list = document.querySelector('#document-tabs');
  const grip = document.querySelector('#drag-tabs');
  const tip = document.querySelector('#tab-tip');
  const ghost = document.createElement('div');
  ghost.id = 'tab-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  ghost.hidden = true;
  const marker = document.createElement('div');
  marker.id = 'tab-insertion';
  marker.setAttribute('aria-hidden', 'true');
  marker.hidden = true;
  bar.append(ghost, marker);
  let active, drag, timer, resumeFocus, layout, preview, scrollFrame;

  function hideTip() {
    clearTimeout(timer);
    tip.hidden = true;
  }

  function showTip(tab) {
    hideTip();
    const label = tab.querySelector('.tab-name');
    if (drag || preview || label.scrollWidth <= label.clientWidth) return;
    timer = setTimeout(() => {
      tip.textContent = label.textContent;
      tip.hidden = false;
      tip.style.left = Math.max(6, Math.min(tab.getBoundingClientRect().left, innerWidth - tip.offsetWidth - 6)) + 'px';
    }, 400);
  }

  function createTab(id) {
    const tab = document.createElement('div');
    tab.className = 'document-tab';
    tab.dataset.id = id;
    tab.innerHTML = '<button class="tab-select" role="tab"><span class="tab-name" dir="auto"></span></button><button class="tab-close">×</button>';
    tab.onpointerenter = () => showTip(tab);
    tab.onpointerleave = hideTip;
    tab.querySelector('.tab-close').onclick = () => bridge('tab', {action:'close', id});
    tab.querySelector('.tab-select').onkeydown = event => {
      const next = {ArrowLeft:tab.previousElementSibling || list.lastElementChild,
        ArrowRight:tab.nextElementSibling || list.firstElementChild,
        Home:list.firstElementChild, End:list.lastElementChild}[event.key];
      if (next) {
        event.preventDefault();
        bridge('tab', {action:'select', id:next.dataset.id});
      }
    };
    return tab;
  }

  function translate() {
    for (const button of list.querySelectorAll('.tab-close')) {
      button.setAttribute('aria-label', t('closeDocument') + ' ' + button.previousElementSibling.textContent);
    }
  }

  function update({items, active:current, pending = false}) {
    bar.hidden = false;
    // This view can lend its tab strip to a new, still loading document.
    // Keep the old editor's layout and scroll position, but never edit it.
    if (bar.classList.contains('pending') !== pending) {
      if (pending && !bar.contains(document.activeElement)) resumeFocus = document.activeElement;
      bar.classList.toggle('pending', pending);
      for (let sibling = bar.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
        sibling.inert = pending;
      }
      // Making the editor inert clears its keyboard focus. Restore it on
      // return unless the user has already focused another control.
      if (!pending) {
        if (document.activeElement === document.body && resumeFocus?.isConnected) {
          resumeFocus.focus({preventScroll:true});
        }
        resumeFocus = null;
      }
    }
    const previous = new Map(Array.from(list.children, tab => [tab.dataset.id, tab]));
    let selected;
    items.forEach(({id, name, dirty}, index) => {
      const tab = previous.get(id) || createTab(id);
      previous.delete(id);
      if (list.children[index] !== tab) list.insertBefore(tab, list.children[index] || null);
      const label = tab.querySelector('.tab-name');
      if (label.textContent !== name) label.textContent = name;
      const button = tab.querySelector('.tab-select');
      button.setAttribute('aria-selected', id === current);
      button.tabIndex = id === current ? 0 : -1;
      tab.classList.toggle('dirty', dirty);
      tab.classList.toggle('active', id === current);
      if (current === id) selected = tab;
    });
    // A keyboard close or failed lazy load can remove the source mid-drag.
    if (drag && previous.has(drag.id)) finish({},true);
    for (const tab of previous.values()) tab.remove();
    translate();
    if (active !== current || previous.size) hideTip();
    active = current;
    if (!drag?.moving && !preview) selected?.scrollIntoView({inline:'nearest', block:'nearest'});
    measure();
    if (preview) drawInsertion();
  }

  // Tabs have equal flex widths. Report their origin and width so another
  // window can drop without waiting for a reply from this renderer.
  function measure() {
    const count = list.childElementCount;
    if (!count || bar.hidden || !innerWidth) return;
    const first = list.firstElementChild.getBoundingClientRect().left;
    const last = list.lastElementChild.getBoundingClientRect().right;
    // The temporary scroll to the end for a body drop is only a preview.
    // A quick release over the strip must use its original scroll position.
    const offset = preview && preview.x == null ? list.scrollLeft - preview.initialScroll : 0;
    const start = (first + offset) / innerWidth, step = (last - first) / count / innerWidth;
    if (step <= 0 || (layout?.start === start && layout.step === step && layout.count === count)) return;
    layout = {start,step,count};
    bridge('tabLayout', layout);
  }

  // Slots are numbered before removing the source. Its two adjacent
  // slots both leave it in place. Keep the marker out of the flex layout.
  function slotAt(x) {
    if (x == null) return list.childElementCount;
    return Math.max(0, Math.min(layout.count, Math.round((x - layout.start) / layout.step)));
  }

  function drawInsertion() {
    if (!preview || !layout) return;
    const index = slotAt(preview.x);
    const {left,right} = list.getBoundingClientRect();
    const source = preview.local && drag?.source;
    marker.hidden = !!source && (list.children[index] === source || list.children[index-1] === source);
    const edge = (layout.start + index * layout.step) * innerWidth;
    marker.style.left = Math.round(Math.max(left, Math.min(right - 4, edge))) + 'px';
    if (preview.x == null || scrollFrame || list.scrollWidth <= list.clientWidth) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      if (preview?.x == null) return;
      const pointer = preview.x * innerWidth;
      if (pointer < left + 28) list.scrollLeft -= 9;
      else if (pointer > right - 28) list.scrollLeft += 9;
    });
  }

  function indicate(position, restore = true) {
    if (!position) {
      if (!preview) return;
      cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
      marker.hidden = true;
      if (restore) list.scrollLeft = preview.initialScroll;
      preview = null;
      measure();
      return;
    }
    // Previewing an append or scrolling past the edge must not leave the
    // selected tab off screen after Escape or when leaving this window.
    const initialScroll = preview?.initialScroll ?? list.scrollLeft;
    if (position.x == null) list.scrollLeft = list.scrollWidth;
    else if (preview && preview.x == null) list.scrollLeft = initialScroll;
    preview = {...position,initialScroll};
    hideTip();
    measure();
    drawInsertion();
  }

  function highlight({show,x}) {
    if (show) indicate({x});
    else if (!preview?.local) indicate(null);
  }

  list.onwheel = event => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) list.scrollLeft += event.deltaY;
  };
  list.onscroll = () => {
    hideTip();
    measure();
    if (preview) drawInsertion();
  };
  window.addEventListener('resize', () => {
    hideTip();
    if (!preview) list.querySelector('.active')?.scrollIntoView({inline:'nearest', block:'nearest'});
    measure();
    if (preview) drawInsertion();
  });
  window.addEventListener('blur', hideTip);

  // Capture on a stable element so a native title/dirty update can't interrupt a drag.
  function onStrip(event) {
    return event.clientX >= 0 && event.clientX < innerWidth && event.clientY >= 0 && event.clientY < bar.offsetHeight;
  }
  function send(action, event) {
    const message = {action, id:drag.id, all:drag.all, x:event.screenX ?? 0, y:event.screenY ?? 0};
    if (action === 'end' && onStrip(event)) {
      measure();
      message.index = slotAt(event.clientX / innerWidth);
    }
    bridge('tab', message);
  }
  bar.onpointerdown = event => {
    if (event.button !== 0 || drag || event.target.closest('.tab-close')) return;
    hideTip();
    const tab = event.target.closest('.document-tab');
    drag = {pointer:event.pointerId, id:tab?.dataset.id ?? active, all:!tab,
      x:event.screenX, y:event.screenY, source:tab || grip, moving:false};
    bar.setPointerCapture(event.pointerId);
  };
  bar.onpointermove = event => {
    if (drag?.pointer !== event.pointerId) return;
    if (!drag.moving) {
      if (Math.hypot(event.screenX - drag.x, event.screenY - drag.y) < 6) return;
      drag.moving = true;
      drag.source.classList.add('dragging');
      const label = (drag.all ? list.querySelector('.active') : drag.source).querySelector('.tab-name');
      ghost.textContent = (drag.all ? '(' + list.childElementCount + ') ' : '') + label.textContent;
      ghost.hidden = false;
      send('start', event);
    } else send('move', event);
    indicate(!drag.all && onStrip(event) ? {x:event.clientX / innerWidth, local:true} : null);
    const x = Math.max(4, Math.min(innerWidth - ghost.offsetWidth - 4, event.clientX + 10));
    ghost.style.transform = `translate(${x}px, ${Math.max(37, event.clientY + 10)}px)`;
  };
  function finish(event, cancel) {
    if (!drag) return;
    if (drag.moving) send(cancel ? 'cancel' : 'end', event);
    else if (!cancel && !drag.all) send('select', event);
    indicate(null,cancel || marker.hidden);
    ghost.hidden = true;
    drag.source.classList.remove('dragging');
    drag = null;
  }
  bar.onpointerup = event => {
    if (drag?.pointer === event.pointerId) finish(event, false);
  };
  bar.onlostpointercapture = bar.onpointercancel = event => {
    if (drag?.pointer === event.pointerId) finish(event, true);
  };
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag) finish(event, true);
  });
  list.onclick = event => {
    const tab = event.target.closest('.tab-select');
    if (tab && event.detail === 0) bridge('tab', {action:'select', id:tab.parentElement.dataset.id});
  };
  return {update, translate, highlight};
}
