import {atOrBefore} from './preview-index.js';

const rowHeight = 29;

export function setupOutline(preview, list, empty, translate, isOpen) {
  let entries = [], pages, frame = 0, current = -1;
  let windowStart = -1, windowEnd = -1;
  const virtual = () => pages && entries.length > 256;

  function button(entry, i) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'outline-entry';
    el.style.setProperty('--depth', entry.level - 1);
    el.textContent = entry.title || translate('outlineUntitled');
    if (!entry.title) el.dataset.empty = '';
    if (i === current) el.setAttribute('aria-current', 'true');
    el.title = entry.title;
    el.dataset.index = i;
    return el;
  }
  function fill() {
    if (virtual() && !isOpen()) return;
    const first = virtual() ? Math.max(0, Math.floor(list.scrollTop / rowHeight) - 8) : 0;
    const end = virtual() ? Math.min(entries.length, first + Math.ceil(list.clientHeight / rowHeight) + 16) : entries.length;
    if (first === windowStart && end === windowEnd) return;
    windowStart = first;
    windowEnd = end;
    const fragment = document.createDocumentFragment();
    const spacer = size => {
      const el = document.createElement('div');
      el.style.height = size * rowHeight + 'px';
      fragment.appendChild(el);
    };
    if (first) spacer(first);
    for (let i = first; i < end; i++) fragment.appendChild(button(entries[i], i));
    if (end < entries.length) spacer(entries.length - end);
    list.replaceChildren(fragment);
  }
  function update() {
    frame = 0;
    if (!isOpen() || !entries.length) return;
    fill();
    const max = preview.scrollHeight - preview.clientHeight;
    let next;
    if (max > 0 && preview.scrollTop >= max - 1) next = entries.length - 1;
    else if (pages) next = atOrBefore(entries, pages.currentLine(), entry => entry.line);
    else next = atOrBefore(entries, preview.getBoundingClientRect().top + 36, entry => entry.heading.getBoundingClientRect().top);
    if (next === current) return;
    list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    list.querySelector('[data-index="' + next + '"]')?.setAttribute('aria-current', 'true');
    current = next;
  }
  function schedule() {
    if (!frame && isOpen()) frame = requestAnimationFrame(update);
  }
  list.addEventListener('click', event => {
    const entry = entries[event.target.closest('.outline-entry')?.dataset.index];
    if (!entry) return;
    if (pages) pages.revealLine(entry.line);
    else preview.scrollTo({top:preview.scrollTop + entry.heading.getBoundingClientRect().top - preview.getBoundingClientRect().top - 12});
    schedule();
  });
  list.addEventListener('scroll', schedule, {passive:true});
  preview.addEventListener('scroll', schedule, {passive:true});
  new ResizeObserver(schedule).observe(list);
  return {
    schedule,
    rebuild(paged) {
      const scroll = list.scrollTop;
      pages = paged;
      entries = pages ? pages.headings : Array.from(preview.querySelectorAll('h1,h2,h3,h4,h5,h6'), heading => ({
        heading, level:Number(heading.tagName.slice(1)), title:heading.textContent.replace(/\s+/g, ' ').trim()
      }));
      windowStart = windowEnd = current = -1;
      list.classList.toggle('paged', !!virtual());
      list.style.setProperty('--row-height', rowHeight + 'px');
      if (!isOpen() && virtual()) list.replaceChildren();
      else fill();
      list.scrollTop = scroll;
      empty.hidden = entries.length > 0;
      schedule();
    }
  };
}
