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
  bar.append(ghost);
  let active, drag, timer, resumeFocus;

  function hideTip() {
    clearTimeout(timer);
    tip.hidden = true;
  }

  function showTip(tab) {
    hideTip();
    const label = tab.querySelector('.tab-name');
    if (drag || label.scrollWidth <= label.clientWidth) return;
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
    for (const tab of previous.values()) tab.remove();
    translate();
    if (active !== current || previous.size) hideTip();
    active = current;
    selected?.scrollIntoView({inline:'nearest', block:'nearest'});
  }

  list.onwheel = event => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) list.scrollLeft += event.deltaY;
  };
  list.onscroll = hideTip;
  window.addEventListener('resize', () => {
    hideTip();
    list.querySelector('.active')?.scrollIntoView({inline:'nearest', block:'nearest'});
  });
  window.addEventListener('blur', hideTip);

  // Capture on a stable element so a native title/dirty update can't interrupt a drag.
  function send(action, event) {
    bridge('tab', {action, id:drag.id, all:drag.all, x:event.screenX, y:event.screenY});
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
    ghost.style.transform = `translate(${event.clientX + 10}px, ${event.clientY + 10}px)`;
  };
  function finish(event, cancel) {
    if (!drag) return;
    if (drag.moving) send(cancel ? 'cancel' : 'end', event);
    else if (!cancel && !drag.all) send('select', event);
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
  return {update, translate, highlight:show => bar.classList.toggle('tab-target', show)};
}
