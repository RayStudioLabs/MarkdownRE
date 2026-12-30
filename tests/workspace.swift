// Exercise the real tab, file and renderer code across process boundaries.
// Never read the user's defaults, draft directory or pasteboard.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
defer { preferences.removePersistentDomain(forName:testDomain) }
let owner = AppDelegate()
owner.server = try ResourceServer(resources:URL(fileURLWithPath:CommandLine.arguments[1]))
owner.setupMenus()
let directory = URL(fileURLWithPath:CommandLine.arguments[2], isDirectory:true)
let phase = CommandLine.arguments[3]
let workspace = directory.appendingPathComponent("Session", isDirectory:true)
let emptyWorkspace = directory.appendingPathComponent("Explicit", isDirectory:true)
let retryWorkspace = directory.appendingPathComponent("Retry", isDirectory:true)
let clean = directory.appendingPathComponent("更新 100%.md")
let conflict = directory.appendingPathComponent("conflict.md")
let missing = directory.appendingPathComponent("missing.md")
let large = directory.appendingPathComponent("long.md")
let inactive = directory.appendingPathComponent("background.md")
let extra = directory.appendingPathComponent("extra.md")
let draft = "未命名草稿 🍵\nSecond line"
let autosaved = "Preserve even without Quit 📝"
let original = "End 😀\n"
let prefix = String(repeating:"长文档 **Markdown** 🍵\n", count:100_000)
let firstFrame = NSRect(x:10, y:80, width:650, height:430)
let secondFrame = NSRect(x:30, y:90, width:720, height:460)

func fail(_ reason: String) -> Never {
    FileHandle.standardError.write(Data("FAIL \(phase) — \(reason)\n".utf8))
    exit(1)
}
func wait(_ label: String, _ predicate: () -> Bool) {
    let deadline = Date(timeIntervalSinceNow:20)
    while !predicate() {
        if Date() > deadline { fail("timeout waiting for " + label) }
        RunLoop.main.run(until:Date(timeIntervalSinceNow:0.02))
    }
}
func file(_ url: URL) -> DocumentWindow {
    let matches = owner.windows.filter { $0.url?.lastPathComponent == url.lastPathComponent }
    guard matches.count == 1 else { fail("expected one tab for " + url.lastPathComponent) }
    return matches[0]
}
func shown(_ doc: DocumentWindow) {
    wait("display of " + doc.name) { doc.ready && doc.loadingView.isHidden && doc.group.displayed === doc }
}
func editor(_ doc: DocumentWindow, layout: String, paged: Bool = false) {
    shown(doc)
    wait(layout + " editor") {
        guard doc.layout == layout else { return false }
        var ready: Bool?
        doc.web.callAsyncJavaScript("""
            const editor = document.querySelector('#editor:not([aria-busy])');
            return !document.getElementById('app').inert && document.getElementById('workspace').dataset.layout === layout &&
                !!editor?.querySelector('.monaco-editor textarea') &&
                (!paged || (editor.dataset.source === 'disk' && +editor.dataset.modelUnits <= 131072));
            """, arguments:["layout":layout,"paged":paged], in:nil, in:.page) { result in
            switch result {
            case .success(let value): ready = value as? Bool ?? false
            case .failure(let error): fail(error.localizedDescription)
            }
        }
        wait("WebKit reply") { ready != nil }
        return ready == true
    }
}
func queuePaste(_ doc: DocumentWindow, _ text: String) {
    doc.web.callAsyncJavaScript("""
        const field = document.querySelector('.monaco-editor textarea');
        field.focus();
        const data = new DataTransfer();
        data.setData('text/plain', text);
        field.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
        """, arguments:["text":text], in:nil, in:.page) { result in
        if case .failure(let error) = result { fail(error.localizedDescription) }
    }
}
func persist(expectSuccess: Bool = true) {
    var decision: Bool?
    owner.prepareToQuit { decision = $0 }
    wait("quit checkpoint") { decision != nil }
    guard decision == expectSuccess else { fail("unexpected quit decision") }
}
func encoded(_ text: String) -> Data {
    Data([0xfe,0xff]) + text.replacingOccurrences(of:"\n", with:"\r\n").data(using:.utf16BigEndian)!
}

switch phase {
case "create":
    try Data("Original".utf8).write(to:clean)
    try Data("Disk".utf8).write(to:conflict)
    try Data("Missing file".utf8).write(to:missing)
    try encoded(original).write(to:large)
    try Data("Base".utf8).write(to:inactive)
    try Data("Extra".utf8).write(to:extra)
    owner.startWorkspace(in:workspace, opening:[clean, conflict])
    wait("launch files") { owner.windows.count == 2 }
    let edited = file(conflict)
    shown(edited)
    edited.send(["type":"layout", "layout":"editor"])
    editor(edited, layout:"editor")
    queuePaste(edited, "Local ")
    wait("small edit") { edited.isEdited && edited.text == "Local Disk" }
    owner.open(missing)
    owner.open(nil)
    let untitled = owner.windows.last!
    precondition(untitled.url == nil)
    shown(untitled)
    untitled.send(["type":"layout", "layout":"horizontal"])
    editor(untitled, layout:"horizontal")
    queuePaste(untitled, draft)
    wait("draft") { untitled.isEdited && untitled.text == draft }

    owner.open(large)
    let document = file(large)
    shown(document)
    document.group.transfer(document, all:false, to:DocumentGroup())
    untitled.window.setFrame(firstFrame, display:false)
    document.window.setFrame(secondFrame, display:false)
    owner.open(inactive)
    let background = file(inactive)
    shown(background)
    background.send(["type":"layout", "layout":"editor"])
    editor(background, layout:"editor")
    queuePaste(background, "New ")
    wait("background edit") { background.isEdited && background.text == "New Base" }
    owner.open(nil)
    precondition(document.group.tabs.count == 3 && document.group.tabs.last!.url == nil)
    document.show()
    document.send(["type":"layout", "layout":"editor"])
    editor(document, layout:"editor")
    // Moving the active editor must also change the persisted tab order.
    document.web.evaluateJavaScript("""
        (() => {
            const id = document.querySelector('.document-tab.active').dataset.id;
            for (const action of ['start','end'])
                window.webkit.messageHandlers.app.postMessage({type:'tab',action,id,index:2});
        })();
    """)
    wait("move editor to the second position") { document.group.tabs[1] === document }
    precondition(document.group.selected === document && document.group.displayed === document)
    untitled.show() // Make the first group active, with one selected tab in each group.
    precondition(owner.lastGroup === untitled.group)
    queuePaste(document, prefix)
    persist() // No intervening run loop. Quit must wait for the staged paste.
    guard try Data(contentsOf:large) == encoded(original), try Data(contentsOf:conflict) == Data("Disk".utf8)
    else { fail("checkpoint wrote to an original file") }
    print("PASS quit during a 100,000-line paste and independent file and draft edits")

case "restore":
    try Data("Updated externally".utf8).write(to:clean, options:.atomic)
    try Data("New external version".utf8).write(to:conflict, options:.atomic)
    try FileManager.default.removeItem(at:missing)
    owner.startWorkspace(in:workspace)
    wait("seven restored tabs") { owner.windows.count == 7 }
    let first = file(clean).group
    let second = file(large).group
    precondition(first !== second && first.tabs.map(\.url) == [clean, conflict, missing, nil])
    precondition(second.tabs.map(\.url) == [inactive, large, nil])
    let untitled = first.tabs.last!
    let document = file(large)
    precondition(first.selected === untitled && second.selected === document)
    editor(untitled, layout:"horizontal")
    editor(document, layout:"editor", paged:true)
    precondition(owner.lastGroup === first)
    if let screen = NSScreen.screens.first?.visibleFrame, screen.width >= 750 && screen.height >= 550 {
        precondition(first.window.frame.size == firstFrame.size && second.window.frame.size == secondFrame.size)
    }
    precondition(untitled.isEdited && untitled.text == draft)
    precondition(!file(clean).ready && !file(conflict).ready && !file(missing).ready && !second.tabs[2].ready)
    guard document.isEdited, let source = document.source,
          source.length == prefix.utf16.count + original.utf16.count,
          try source.read(start:prefix.utf16.count, length:original.utf16.count) == original
    else { fail("paged draft did not survive the restart") }
    document.requestSave()
    wait("UTF-16 save") { !document.isEdited }
    guard try Data(contentsOf:large) == encoded(prefix + original) else { fail("BOM, line endings or edit lost") }
    second.closeTab(second.tabs[2])
    wait("inactive tab close") { second.tabs.count == 2 }
    let background = file(inactive)
    precondition(!background.ready && background.isEdited && background.pendingRestore != nil)
    let save = Timer(timeInterval:0.1, repeats:false) { _ in
        if background.pendingRestore != nil { fail("prompted to save a draft before loading it") }
        NSApp.stopModal(withCode:.alertFirstButtonReturn)
    }
    RunLoop.main.add(save, forMode:.modalPanel)
    second.window.performClose(nil)
    wait("non-final window close") { owner.windows.count == 4 }
    guard !save.isValid, try Data(contentsOf:inactive) == Data("New Base".utf8)
    else { fail("non-final window close lost a background edit") }
    let updated = file(clean)
    updated.show()
    shown(updated)
    precondition(!updated.isEdited && updated.text == "Updated externally")
    let recovered = file(missing)
    // It was clean at shutdown, but the original has since disappeared.
    // Closing it without first viewing it must not discard the only copy.
    let cancel = Timer(timeInterval:0.1, repeats:false) { _ in NSApp.stopModal(withCode:.alertSecondButtonReturn) }
    RunLoop.main.add(cancel, forMode:.modalPanel)
    first.closeTab(recovered)
    wait("protect the unloaded recovery copy") { !cancel.isValid && first.tabs.contains(recovered) }
    recovered.show()
    shown(recovered)
    precondition(recovered.isEdited && recovered.text == "Missing file")
    precondition(!FileManager.default.fileExists(atPath:missing.path))
    persist() // Includes the still-unloaded, externally changed dirty tab.
    print("PASS groups, sizes, order, focus, lazy tabs, layouts, UTF-16BE CRLF save, external changes and missing file")

case "incoming":
    owner.startWorkspace(in:workspace, opening:[extra, conflict, conflict])
    wait("new and duplicate launch files") { owner.windows.count == 5 }
    let edited = file(conflict)
    editor(edited, layout:"editor")
    precondition(edited.group.selected === edited && edited.isEdited && edited.text == "Local Disk")
    let cancel = Timer(timeInterval:0.1, repeats:false) { _ in NSApp.stopModal(withCode:.alertFirstButtonReturn) }
    RunLoop.main.add(cancel, forMode:.modalPanel)
    precondition(!edited.save() && !cancel.isValid && edited.isEdited)
    guard try Data(contentsOf:conflict) == Data("New external version".utf8) else { fail("overwrote a conflict") }
    let keep = Timer(timeInterval:0.1, repeats:false) { _ in NSApp.stopModal(withCode:.alertSecondButtonReturn) }
    RunLoop.main.add(keep, forMode:.modalPanel)
    edited.group.closeTab(edited)
    wait("cancelled tab close") { !keep.isValid }
    precondition(file(conflict) === edited && edited.isEdited)
    let added = file(extra)
    precondition(added.group === edited.group)
    added.group.closeTab(added)
    wait("explicit close") { owner.windows.count == 4 }
    edited.window.performClose(nil)
    wait("last native window close") { owner.windows.isEmpty }
    persist()
    print("PASS launch deduplication, conflict protection and closing the last native window")

case "reopen":
    owner.startWorkspace(in:workspace)
    wait("reopen after last window close") { owner.windows.count == 4 }
    let edited = file(conflict)
    editor(edited, layout:"editor")
    precondition(edited.group.tabs.map(\.url) == [clean, conflict, missing, nil])
    precondition(edited.group.selected === edited && edited.text == "Local Disk" && edited.isEdited)
    let untitled = edited.group.tabs.last!
    untitled.show()
    editor(untitled, layout:"horizontal")
    precondition(untitled.text == draft && untitled.isEdited)
    print("PASS last window retained its original selection, tab order and unsaved drafts")

    // Do not run the quit handler. A new file opened after the edit serves as
    // a marker that the autosave containing this edit has been committed.
    let manifest = workspace.appendingPathComponent("workspace-v1.json")
    func hasMarker() -> Bool {
        (try? String(contentsOf:manifest, encoding:.utf8).contains(extra.lastPathComponent)) == true
    }
    precondition(!hasMarker())
    owner.open(nil)
    let pending = owner.windows.last!
    shown(pending)
    pending.send(["type":"layout", "layout":"editor"])
    editor(pending, layout:"editor")
    queuePaste(pending, autosaved)
    wait("edit before interruption") { pending.isEdited && pending.text == autosaved }
    owner.open(extra)
    wait("autosave after edit") { hasMarker() }

case "interrupt":
    owner.startWorkspace(in:workspace)
    wait("interrupted session") { owner.windows.count == 6 }
    let group = file(extra).group
    precondition(group.selected === file(extra) && group.tabs.count == 6)
    let pending = group.tabs[4]
    pending.show()
    editor(pending, layout:"editor")
    precondition(pending.url == nil && pending.isEdited && pending.text == autosaved)
    print("PASS autosave reopened the new draft after process exit without a quit callback")
    let protected = file(missing)
    protected.show()
    shown(protected)
    func recoveryNoticeVisible() -> Bool {
        var visible: Bool?
        protected.web.evaluateJavaScript("!document.getElementById('workspace-notice').hidden") { value, _ in
            visible = value as? Bool
        }
        wait("recovery notice") { visible != nil }
        return visible == true
    }
    precondition(recoveryNoticeVisible())
    let recreate = Timer(timeInterval:0.1, repeats:false) { _ in NSApp.stopModal(withCode:.alertSecondButtonReturn) }
    RunLoop.main.add(recreate, forMode:.modalPanel)
    precondition(protected.save() && !recreate.isValid && !protected.isEdited)
    guard try Data(contentsOf:missing) == Data("Missing file".utf8), !recoveryNoticeVisible() else {
        fail("explicit save did not finish the recovery")
    }
    print("PASS missing original recreated only on explicit save and recovery notice cleared")

case "close-tab":
    owner.startWorkspace(in:emptyWorkspace, opening:[clean])
    wait("one startup tab") { owner.windows.count == 1 }
    let doc = file(clean)
    shown(doc)
    doc.group.closeTab(doc)
    wait("last explicit tab close") { owner.windows.isEmpty }
    persist()

case "empty":
    owner.startWorkspace(in:emptyWorkspace)
    wait("initial blank tab") { owner.windows.count == 1 }
    let doc = owner.windows[0]
    shown(doc)
    precondition(doc.url == nil && !doc.isEdited && doc.text.isEmpty)
    print("PASS explicitly closed last tab stayed closed")

case "failure":
    // A regular file blocks creation of the draft directory. The editor
    // must remain usable after a failed quit, without removing the blocker.
    try FileManager.default.createDirectory(at:retryWorkspace, withIntermediateDirectories:true)
    let blocker = retryWorkspace.appendingPathComponent("workspace-v1.documents")
    let marker = Data("not a directory".utf8)
    try marker.write(to:blocker)
    owner.startWorkspace(in:retryWorkspace)
    wait("first launch") { owner.windows.count == 1 }
    let doc = owner.windows[0]
    shown(doc)
    doc.send(["type":"layout", "layout":"vertical"])
    editor(doc, layout:"vertical")
    queuePaste(doc, "Keep")
    persist(expectSuccess:false)
    guard try Data(contentsOf:blocker) == marker, doc.isEdited, doc.text == "Keep" else { fail("failed quit lost data") }
    editor(doc, layout:"vertical")
    queuePaste(doc, " typing")
    wait("typing after failed quit") { doc.text == "Keep typing" }
    try FileManager.default.removeItem(at:blocker)
    doc.window.performClose(nil)
    wait("retry after storage recovers") { owner.windows.isEmpty }
    precondition(owner.applicationShouldHandleReopen(app, hasVisibleWindows:false))
    wait("Dock reopen") { owner.windows.count == 1 }
    let restored = owner.windows[0]
    editor(restored, layout:"vertical")
    precondition(restored.isEdited && restored.text == "Keep typing")
    restored.window.performClose(nil)
    wait("second window close") { owner.windows.isEmpty }
    owner.application(app, open:[extra])
    wait("open file while suspended") { owner.windows.count == 2 }
    let opened = file(extra)
    shown(opened)
    precondition(opened.group.tabs.map(\.url) == [nil, extra] && opened.group.selected === opened)
    opened.group.tabs[0].show()
    persist() // Keep the file unselected for the next launch with this workspace.
    print("PASS failed quit, continued editing, retry, Dock reopen and external file open while suspended")

case "discard":
    // A blocked support directory can never be written. After a failed
    // quit, discarding the only draft explicitly should still allow exit.
    let blocked = directory.appendingPathComponent("Blocked")
    let marker = Data("blocked".utf8)
    try marker.write(to:blocked)
    owner.startWorkspace(in:blocked)
    let doc = owner.windows[0]
    shown(doc)
    doc.send(["type":"layout","layout":"editor"])
    editor(doc, layout:"editor")
    queuePaste(doc, "Discard only if requested")
    persist(expectSuccess:false)
    precondition(doc.isEdited && doc.text == "Discard only if requested")
    let discard = Timer(timeInterval:0.1, repeats:false) { _ in NSApp.stopModal(withCode:.alertThirdButtonReturn) }
    RunLoop.main.add(discard, forMode:.modalPanel)
    doc.group.closeTab(doc)
    wait("explicit discard") { owner.windows.isEmpty }
    persist()
    guard !discard.isValid, try Data(contentsOf:blocked) == marker else { fail("discard bypassed confirmation or damaged the profile") }
    print("PASS quit after explicit discard with permanently unavailable storage")

case "opening":
    // The last launch argument already exists in the workspace. The first
    // argument needs asynchronous loading and must not steal focus later.
    owner.startWorkspace(in:retryWorkspace, opening:[large, extra])
    persist() // The large-file open is still queued when Quit arrives.
    let group = file(extra).group
    guard owner.windows.count == 3, file(large).source != nil,
          group.tabs.map(\.url) == [nil, extra, large], group.selected === file(extra)
    else { fail("queued open skipped a file or stole focus from the last launch argument") }
    let state = try WorkspaceStore(in:retryWorkspace).load()
    guard state.windows.count == 1, state.windows[0].selected == 1,
          state.windows[0].tabs.map(\.url) == [nil, extra, large]
    else { fail("quit skipped a pending open or saved the wrong selection") }
    print("PASS ordered launch arguments and quit during asynchronous file open")

case "unavailable":
    let profile = directory.appendingPathComponent("Temporary failure")
    let storage = WorkspaceStore(in:profile)
    _ = try storage.load()
    let tab = WorkspaceTab(token:UUID(), path:nil, layout:"editor", modified:true, mark:Data(), newline:"\n",
                           revision:nil, payload:.small(draft))
    try storage.save(WorkspaceState(windows:[WorkspaceWindow(frame:firstFrame, selected:0, tabs:[tab])]))
    let body = storage.bodyURL(try storage.load().windows[0].tabs[0].body!.id)
    let offline = directory.appendingPathComponent("Temporarily missing")
    try FileManager.default.moveItem(at:body, to:offline)
    owner.startWorkspace(in:profile)
    let doc = owner.windows[0]
    shown(doc)
    precondition(doc.restoreFailed && doc.pendingRestore != nil && doc.isEdited)
    let cancel = Timer(timeInterval:0.1, repeats:false) { _ in NSApp.stopModal(withCode:.alertFirstButtonReturn) }
    RunLoop.main.add(cancel, forMode:.modalPanel)
    doc.group.closeTab(doc)
    wait("cancel closing unavailable draft") { !cancel.isValid && owner.windows.count == 1 }
    persist(expectSuccess:false)
    try FileManager.default.moveItem(at:offline, to:body)
    doc.web.evaluateJavaScript("document.getElementById('retry-workspace').click()")
    wait("retry unavailable draft") { doc.pendingRestore == nil }
    editor(doc, layout:"editor")
    precondition(doc.text == draft && doc.isEdited)
    persist()
    print("PASS unavailable draft kept its tab through failed quit, Cancel and Retry")

default: fail("unknown phase")
}
