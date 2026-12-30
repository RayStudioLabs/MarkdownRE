const {BaseWindow, screen} = require('electron');
const path = require('node:path');

// Once shown, a document keeps its own renderer. Moving a tab only reparents it.
function createTabManager({send, name, confirmClose, dispose, updateChecks, mount, changed, quit, isQuitting}) {
  const recent = [];
  let drag;

  function remember(win) {
    const index = recent.indexOf(win);
    if (index >= 0) recent.splice(index, 1);
    if (!win.isDestroyed()) recent.unshift(win);
  }

  function refresh(win) {
    const doc = win.active;
    if (!doc || win.isDestroyed()) return;
    const dirty = doc.dirty;
    win.setTitle(`${dirty ? '● ' : ''}${name(doc)} — MarkdownRE`);
    win.setDocumentEdited(dirty);
    const message = {
      type:'tabs', active:String(doc.id),
      items:win.tabs.map(tab => ({id:String(tab.id), name:name(tab), dirty:tab.dirty}))
    };
    send(doc, message);
    if (win.displayed && win.displayed !== doc) send(win.displayed, {...message, pending:true});
  }

  function resize(win) {
    const [width,height] = win.getContentSize();
    (win.active?.view || win.startView)?.setBounds({x:0,y:0,width,height});
    if (win.displayed && win.displayed !== win.active) win.displayed.view.setBounds({x:0,y:0,width,height});
  }

  function closeStartPage(win) {
    const view = win.startView;
    if (!view) return;
    win.startView = null;
    if (!win.isDestroyed()) win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  function activate(doc) {
    if (!doc.view) mount(doc);
    const {win,view} = doc;
    if (win.active !== doc) changed();
    win.active = doc;
    // The old renderer paints the new tab strip until the new renderer
    // has its own toolbar. A late displayReady cannot change selection.
    if (win.displayed !== doc && (doc.painted || !win.displayed?.painted)) {
      if (win.displayed) detachView(win);
      closeStartPage(win);
      win.displayed = doc;
      win.contentView.addChildView(view);
      if (drag?.target?.win === win) highlight(win);
    }
    resize(win);
    refresh(win);
    if (win.isFocused()) {
      if (win.displayed === doc) view.webContents.focus();
      updateChecks(win);
    }
  }

  function displayReady(doc) {
    doc.painted = true;
    // Pointer capture belongs to the old strip until the drag ends.
    if (doc.win.active === doc && doc.win.displayed !== doc && drag?.source !== doc.win) activate(doc);
  }

  function focus(doc) {
    const {win} = doc;
    const wasFocused = win.isFocused();
    activate(doc);
    if (recent[0] !== win) {
      remember(win);
      changed();
    }
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    if (!win.isFocused()) {
      win.focus();
      // A menu click toggles the checkbox before native focus is delivered.
      updateChecks(win);
    }
    // On X11, requesting renderer focus can also activate its parent.
    // Do this only for an explicit activation, never in reply to FocusIn.
    if (process.platform === 'linux' && !wasFocused && win.displayed === doc)
      doc.view.webContents.focus();
  }

  function detachView(win) {
    if (drag?.source === win) {
      highlight(null);
      drag = null;
    }
    win.contentView.removeChildView(win.displayed.view);
    win.displayed = null;
  }

  function remove(win, tabs) {
    changed();
    const index = win.tabs.indexOf(win.active);
    win.tabs = win.tabs.filter(tab => !tabs.includes(tab));
    if (tabs.includes(win.displayed)) detachView(win);
    if (tabs.includes(win.active)) {
      win.active = null;
      if (win.tabs.length) activate(win.tabs[Math.min(index,win.tabs.length-1)]);
    } else if (!win.displayed && win.active) {
      activate(win.active);
    } else refresh(win);
  }

  async function close(win, tabs) {
    if (win.closing || tabs.some(tab => tab.reloading || tab.exportingPDF)) return;
    win.closing = true;
    try {
      for (const tab of tabs) {
        tab.closing = true;
        const ok = await confirmClose(tab);
        tab.closing = false;
        if (!ok || win.isDestroyed()) return;
        remove(win,[tab]);
        dispose(tab);
      }
      if (!win.tabs.length) win.destroy();
    } finally {
      win.closing = false;
    }
  }

  function forget(doc) {
    const {win} = doc;
    remove(win,[doc]);
    dispose(doc);
    if (!win.tabs.length) win.destroy();
  }

  function contains(bounds, x, y) {
    return x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height;
  }

  function targetAt(source, x, y, stripOnly) {
    if (!stripOnly && contains(source.getBounds(),x,y)) return;
    return recent.find(win => {
      if (win === source || win.closing || !win.isVisible() || win.isMinimized()) return false;
      const bounds = win.getContentBounds();
      return stripOnly ? contains({...bounds,height:34},x,y) : contains(win.getBounds(),x,y);
    });
  }

  function highlight(target) {
    const strip = target?.displayed;
    if (!drag || strip === drag.target) return;
    if (drag.target) send(drag.target,{type:'tabTarget',show:false});
    drag.target = strip;
    if (strip) send(strip,{type:'tabTarget',show:true});
  }

  function transfer(source, target, tabs, active) {
    remove(source,tabs);
    for (const tab of tabs) {
      tab.win = target;
      target.tabs.push(tab);
    }
    focus(active);
    if (!source.tabs.length) source.destroy();
  }

  function createWindow(position = {}) {
    const win = new BaseWindow({
      title:'MarkdownRE',width:1100,height:750,minWidth:600,minHeight:400,show:false,...position,
      backgroundColor:'#fdf6e3',icon:path.join(__dirname,'../macos/assets/MarkdownRE.png')
    });
    win.tabs = [];
    remember(win);
    // Focus and geometry notifications can continue throughout shutdown.
    // Preserve the user's last selection while the editors are frozen.
    const geometryChanged = () => { if (win.active && !isQuitting()) changed(); };
    win.on('focus', () => {
      if (isQuitting()) return;
      if (recent[0] !== win) {
        remember(win);
        if (win.active) changed();
      }
      updateChecks(win);
      if (process.platform !== 'linux') (win.displayed?.view || win.startView)?.webContents.focus();
    });
    win.on('resize', () => { resize(win); geometryChanged(); });
    win.on('move', geometryChanged);
    win.on('close', event => {
      event.preventDefault();
      if (win.closing) return;
      // Closing the last document window suspends its session, just like
      // quitting. Explicitly closing a tab, even the last, still removes it.
      if (win.active && !recent.some(other => other !== win && other.active)) quit();
      else void close(win,[...win.tabs]);
    });
    win.on('closed', () => {
      remember(win);
      closeStartPage(win);
      if (drag?.source === win) {
        highlight(null);
        drag = null;
      }
      for (const doc of win.tabs) dispose(doc);
    });

    // Linux does not report the end of a native move. The tab-strip grip
    // supports the same whole-window drop on every platform.
    let moving = false;
    win.on('will-move', () => { moving = true; });
    win.on('moved', () => {
      if (!moving || win.closing || !win.active) return;
      moving = false;
      const {x,y} = screen.getCursorScreenPoint();
      const target = targetAt(win,x,y,true);
      if (target) transfer(win,target,win.tabs,win.active);
    });
    return win;
  }

  function handle(sender, {action,id,all,x,y}) {
    const source = sender.win;
    if (source.displayed !== sender) return;
    // A close prompt can interrupt pointer capture, then be cancelled.
    if (source.closing) {
      if (action !== 'cancel' && action !== 'end') return;
      action = 'cancel';
    }
    const tab = source.tabs.find(doc => String(doc.id) === id);
    if (action === 'select' && tab) focus(tab);
    if (action === 'close' && tab) void close(source,[tab]);
    if (action === 'start') {
      highlight(null);
      drag = {source,tab,all:all === true};
    }
    if (drag?.source !== source) return;
    if (action === 'start' || action === 'move') {
      highlight(targetAt(source,x,y,false));
      return;
    }
    if (action !== 'end' && action !== 'cancel') return;
    const session = drag;
    highlight(null);
    drag = null;
    if (action === 'end' && Number.isFinite(x) && Number.isFinite(y)) drop(source,session,x,y);
    if (source.active?.painted && source.displayed !== source.active) activate(source.active);
  }

  function drop(source, session, x, y) {
    const active = session.all ? source.active : session.tab;
    if (!source.tabs.includes(active)) return;

    let target = targetAt(source,x,y,false);
    if (contains({...source.getContentBounds(),height:34},x,y)) return;
    if (!target) {
      const {width,height} = source.getBounds();
      const screenArea = screen.getDisplayNearestPoint({x:Math.round(x),y:Math.round(y)}).workArea;
      const position = {
        x:Math.max(screenArea.x,Math.min(Math.round(x-width/2),screenArea.x+screenArea.width-width)),
        y:Math.max(screenArea.y,Math.min(Math.round(y)-50,screenArea.y+screenArea.height-height))
      };
      if (session.all || source.tabs.length === 1) {
        if (!source.isFullScreen()) source.setPosition(position.x,position.y);
        return;
      }
      target = createWindow({...position,width,height});
    }
    transfer(source,target,session.all ? source.tabs : [active],active);
  }

  function attachStartPage(view) {
    const win = createWindow();
    win.startView = view;
    win.contentView.addChildView(view);
    resize(win);
    return win;
  }

  function restore(docs, selected, bounds) {
    const position = {};
    if (bounds && ['x','y','width','height'].every(k => Number.isInteger(bounds[k]) && Math.abs(bounds[k]) < 1e6)
        && bounds.width > 0 && bounds.height > 0) {
      // A display may have been disconnected since the previous session.
      const area = screen.getDisplayMatching(bounds).workArea;
      const width = Math.max(600, Math.min(bounds.width, area.width));
      const height = Math.max(400, Math.min(bounds.height, area.height));
      const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
      const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
      Object.assign(position, {x,y,width,height});
    }
    const win = createWindow(position);
    win.tabs = docs;
    for (const doc of docs) doc.win = win;
    activate(docs[selected]);
    return win;
  }

  function windows() {
    return recent.filter(win => win.active && !win.isDestroyed()).reverse();
  }

  function add(doc, win = recent.find(win => !win.closing) || createWindow()) {
    doc.win = win;
    win.tabs.push(doc);
    activate(doc);
  }

  return {add, attachStartPage, displayReady, focus, refresh, handle, restore, windows, forget,
    last:() => recent[0], close:doc => close(doc.win,[doc])};
}

module.exports = {createTabManager};
