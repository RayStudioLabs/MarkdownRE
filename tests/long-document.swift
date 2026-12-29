// Off-screen WKWebView test. Deliver a paste directly to Monaco's input without
// reading or modifying NSPasteboard. No window is ordered on screen.
NSApplication.shared.setActivationPolicy(.prohibited)
let server = try ResourceServer(resources: URL(fileURLWithPath: CommandLine.arguments[1]))
let file = URL(fileURLWithPath: CommandLine.arguments[2])
let bom = Data([0xef, 0xbb, 0xbf])
try bom.write(to: file)
let section = String(repeating: "正文 **Markdown** 🍵\n\n", count: 24_998)
let source = "# First\n\n" + section + "## Middle\n\n" + section + "## Last\n\nEnd\nFinal"
let edited = source + " ✅"
precondition(source.utf8.filter { $0 == 10 }.count == 99_999)

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("FAIL: " + message + "\n").utf8))
    exit(1)
}

func waitFor(_ label: String, _ check: () -> Bool) {
    let deadline = Date(timeIntervalSinceNow: 15)
    while !check() {
        if Date() > deadline { fail("Timed out waiting for " + label) }
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
    }
}

func evaluate(_ doc: DocumentWindow, _ script: String, text: String = "") -> Bool {
    var answer: Bool?
    doc.web.callAsyncJavaScript(script, arguments: ["text": text], in: nil, in: .page) { result in
        switch result {
        case .success(let value): answer = value as? Bool ?? false
        case .failure(let error): fail(String(describing:error as NSError))
        }
    }
    waitFor("a response from WebKit") { answer != nil }
    return answer == true
}

func pasteAndSave(_ doc: DocumentWindow, _ addition: String, expected: String, split: Bool = false) throws {
    let start = Date()
    guard evaluate(doc, """
        const input = document.querySelector('.monaco-editor textarea');
        input.focus();
        const data = new DataTransfer();
        data.setData('text/plain', text);
        input.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
        document.querySelector('#save-file').click();
        return true;
        """, text: addition) else { fail("Paste and save did not run") }
    waitFor("native save") { doc.source?.length == expected.utf16.count && !doc.isEdited && !doc.window.isDocumentEdited }
    let milliseconds = Int(-start.timeIntervalSinceNow * 1000)
    guard let saved = doc.url, try Data(contentsOf:saved) == bom + Data(expected.utf8) else { fail("Saved bytes differ") }
    print("WKWebView \(split ? "split" : "editor") paste + immediate save, \(addition.utf16.count) UTF-16 units, \(milliseconds) ms")
    if split { return }
    guard evaluate(doc, """
        const preview = document.querySelector('#preview');
        return !preview.childElementCount && !preview.hasAttribute('aria-busy');
        """) else {
        fail("Hidden preview rendered in editor-only mode")
    }
}

func checkHeading(_ doc: DocumentWindow, _ heading: String) {
    waitFor("virtual preview at " + heading) {
        evaluate(doc, """
            const preview = document.querySelector('#preview.paged');
            if (!preview) return false;
            const target = [...preview.querySelectorAll('h1, h2')].find(node => node.textContent === text);
            if (!target) return false;
            const view = preview.getBoundingClientRect(), box = target.getBoundingClientRect();
            return box.top >= view.top - 1 && box.bottom <= view.bottom + 1 &&
                !!target.closest('.preview-page') && preview.querySelectorAll('.preview-page').length <= 10 &&
                preview.querySelectorAll('*').length < 3000;
            """, text: heading)
    }
}

let doc = try DocumentWindow(server: server, url: file)
waitFor("document startup") { doc.ready && doc.loadingView.isHidden }
doc.send(["type":"layout", "layout":"editor"])
waitFor("Monaco") { evaluate(doc, "return !!document.querySelector('.monaco-editor textarea')") }
try pasteAndSave(doc, source, expected: source)
try pasteAndSave(doc, " ✅", expected: edited)
for (command, expected) in [("undo", source), ("undo", ""), ("redo", source), ("redo", edited)] {
    doc.send(["type":"edit", "command":command])
    waitFor(command) {
        doc.source?.length == expected.utf16.count && doc.window.isDocumentEdited == (expected != edited) &&
        evaluate(doc, "return !!document.querySelector('#editor[data-source=disk]:not([aria-busy])')")
    }
    guard doc.text == expected else { fail("History content differs") }
}
doc.send(["type":"layout", "layout":"preview"])
checkHeading(doc, "First")
doc.window.performClose(nil)
waitFor("window close") { !doc.ready && doc.source == nil }

let reopened = try DocumentWindow(server: server, url: file)
waitFor("document reopen") { reopened.ready && reopened.loadingView.isHidden }
guard reopened.source != nil && evaluate(reopened, "return document.querySelector('#preview').dataset.source === 'disk'") else {
    fail("Reopened file should start from a disk snapshot")
}
checkHeading(reopened, "First")
let oldID = reopened.source?.id
let refreshed = "\u{feff}\n" + edited.replacingOccurrences(of: "# First", with: "# Refreshed")
try (bom + Data(refreshed.utf8)).write(to:file, options:.atomic)
guard evaluate(reopened, "document.querySelector('#reload-file').click(); return true") else { fail("Cannot refresh") }
checkHeading(reopened, "Refreshed")
guard reopened.source != nil && reopened.source?.id != oldID else { fail("Refresh lost the disk snapshot") }
guard evaluate(reopened, """
    document.querySelector('#outline-toggle').click();
    const entry = [...document.querySelectorAll('.outline-entry')].find(e => e.textContent === 'Middle');
    entry?.click();
    return !!entry;
    """) else { fail("Middle heading missing from outline") }
checkHeading(reopened, "Middle")
guard evaluate(reopened, """
    const pane = document.querySelector('#preview');
    pane.scrollTop = pane.scrollHeight;
    return true;
    """) else { fail("Could not scroll the preview") }
checkHeading(reopened, "Last")
guard evaluate(reopened, "return document.querySelector('#preview').textContent.includes('Final ✅')") else {
    fail("Last edit missing from preview")
}
guard evaluate(reopened, """
    document.querySelector('#open-find').click();
    const field = document.querySelector('#find-query');
    field.value = 'Middle';
    field.dispatchEvent(new Event('input'));
    return true;
    """) else { fail("Cannot search") }
checkHeading(reopened, "Middle")
guard reopened.source != nil, reopened.save(), reopened.source != nil,
      try Data(contentsOf:file) == bom + Data(refreshed.utf8) else {
    fail("Preview search or save materialized or modified the file")
}
guard evaluate(reopened, "document.querySelector('#find-close').click(); return true") else { fail("Cannot finish search") }
reopened.send(["type":"layout", "layout":"editor"])
waitFor("editing the disk snapshot") {
    reopened.source != nil && evaluate(reopened, """
        const editor = document.querySelector('#editor[data-source=disk]:not([aria-busy])');
        return !!editor?.querySelector('.monaco-editor textarea') && +editor.dataset.modelUnits <= 131072 &&
            +editor.dataset.lines === 100001 && document.querySelector('#preview').dataset.source === 'disk';
        """)
}
guard reopened.text == refreshed else { fail("Incomplete content on reopen") }
try pasteAndSave(reopened, "📝 ", expected: "📝 " + refreshed)
guard evaluate(reopened, """
    document.querySelector('#open-find').click();
    const query = document.querySelector('#find-query');
    query.value = 'Middle';
    query.dispatchEvent(new Event('input'));
    return true;
    """) else { fail("Cannot start cross-window edit") }
waitFor("middle editing window") {
    evaluate(reopened, """
        const editor = document.querySelector('#editor[data-source=disk]:not([aria-busy])');
        return editor && +editor.dataset.firstLine > 49000 && +editor.dataset.firstLine < 50000 &&
            +editor.dataset.modelUnits <= 131072 && document.querySelector('#find-count').textContent === '1 / 1';
        """)
}
guard evaluate(reopened, "document.querySelector('#find-close').click(); return true") else { fail("Cannot select the match") }
let middleEdited = "📝 " + refreshed.replacingOccurrences(of: "Middle", with: "中间修改")
try pasteAndSave(reopened, "中间修改", expected: middleEdited)
reopened.send(["type":"edit", "command":"selectAll"])
try pasteAndSave(reopened, "替换整篇", expected: "替换整篇")
reopened.send(["type":"edit", "command":"undo"])
waitFor("native select-all undo") {
    reopened.source?.length == middleEdited.utf16.count && reopened.isEdited &&
        evaluate(reopened,"return !!document.querySelector('#editor[data-source=disk]:not([aria-busy])')")
}
reopened.requestSave()
waitFor("native save after undo") { !reopened.isEdited }
guard try Data(contentsOf:file) == bom + Data(middleEdited.utf8) else { fail("Incomplete cross-page undo") }
print("PASS native paged find selection, middle edit, select-all replacement and undo")
reopened.window.performClose(nil)
waitFor("window close") { !reopened.ready && reopened.source == nil }

// Paste into an empty split view with the preview active. Issue the next
// change before the first preview has necessarily finished indexing.
let splitURL = file.deletingLastPathComponent().appendingPathComponent("split.md")
try bom.write(to: splitURL)
let split = try DocumentWindow(server: server, url: splitURL)
waitFor("split startup") { split.ready && split.loadingView.isHidden }
split.send(["type":"layout", "layout":"horizontal"])
waitFor("split editor") { evaluate(split, "return !!document.querySelector('.monaco-editor textarea')") }
try pasteAndSave(split, source, expected: source, split: true)
try pasteAndSave(split, " ✅", expected: edited, split: true)
waitFor("live split preview") {
    evaluate(split, """
        const pane = document.querySelector('#preview.paged');
        if (!pane || pane.hasAttribute('aria-busy')) return false;
        pane.scrollTop = pane.scrollHeight;
        return pane.textContent.includes('Final ✅');
        """)
}
checkHeading(split, "Last")
split.window.performClose(nil)
waitFor("window close") { !split.ready && split.source == nil }
print("PASS WKWebView 100,000 lines in editor and split view, undo/redo, byte-exact saves, disk reopen, bounded navigation, find and edit")

// Queue a real paste, then invoke the native menu path *before WebKit has
// returned*. The host must observe the edit even if it currently looks clean.
let commandURL = file.deletingLastPathComponent().appendingPathComponent("pending.md")
try bom.write(to: commandURL)
let queued = try DocumentWindow(server: server, url: commandURL)
waitFor("menu test startup") { queued.ready && queued.loadingView.isHidden }
queued.send(["type":"layout", "layout":"editor"])
waitFor("menu test editor") { evaluate(queued, "return !!document.querySelector('.monaco-editor textarea')") }
func queuePaste(_ text: String) {
    queued.web.callAsyncJavaScript("""
        const input = document.querySelector('.monaco-editor textarea');
        input.focus();
        const data = new DataTransfer();
        data.setData('text/plain', text);
        input.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
        """, arguments:["text":text], in:nil, in:.page) { result in
        if case .failure(let error) = result { fail("Queued paste failed: \(error)") }
    }
}
queuePaste(source)
queued.requestSave()
waitFor("native menu after large paste") {
    queued.source?.length == source.utf16.count && !queued.isEdited
}
guard try Data(contentsOf:commandURL) == bom + Data(source.utf8) else { fail("Native menu saved stale content") }
guard queued.handlesEdit("undo") && queued.handlesEdit("selectAll") else { fail("Paged editor does not own native menu actions") }
// Simulate cancelling a close after inspecting the pending edit. No system
// dialog, clipboard access or on-screen window is needed for this check.
queuePaste(" ✅")
var closureResult: Bool?
let immediate = DocumentWindow.afterEdits([queued], closing:true, deferred:{ closureResult = $0 }) {
    guard queued.isEdited, queued.source?.length == edited.utf16.count else { fail("Close missed pending input") }
    return false
}
guard immediate == nil else { fail("Native close skipped the editor") }
waitFor("cancelled close") {
    closureResult == false && evaluate(queued,"return !document.getElementById('app').inert")
}
queued.requestSave()
waitFor("save after cancelling close") { !queued.isEdited }
guard try Data(contentsOf:commandURL) == bom + Data(edited.utf8) else { fail("Cancelled close lost content") }
// Closing freezes new input. It must wait for an earlier replacement to
// publish its staged suffix before deciding whether there are unsaved edits.
guard evaluate(queued, """
    const byId = id => document.getElementById(id);
    byId('open-find').click();
    byId('toggle-replace').click();
    byId('find-regex').click();
    byId('find-query').value = '(?<topic>Middle)';
    byId('find-query').dispatchEvent(new Event('input'));
    byId('replace-value').value = 'Next $<topic>';
    byId('replace-value').dispatchEvent(new Event('input'));
    return true;
    """) else { fail("Cannot prepare replacement") }
func queueReplaceAll() {
    waitFor("native replacement enabled") {
        evaluate(queued, "return !document.getElementById('replace-all').disabled")
    }
    queued.web.callAsyncJavaScript("document.getElementById('replace-all').click()",
                                   arguments:[:], in:nil, in:.page) { result in
        if case .failure(let error) = result { fail("Queued replacement failed: \(error)") }
    }
}
let replacedOnce = edited.replacingOccurrences(of: "Middle", with: "Next Middle")
queueReplaceAll()
var replacementClose: Bool?
let replacementImmediate = DocumentWindow.afterEdits([queued], closing:true, deferred:{ replacementClose = $0 }) {
    guard queued.isEdited, queued.source?.length == replacedOnce.utf16.count else { fail("Close raced ahead of replacement") }
    return false
}
guard replacementImmediate == nil else { fail("Close ignored replacement") }
waitFor("cancelled close after replacement") {
    replacementClose == false && evaluate(queued,"return !document.getElementById('app').inert")
}
let replacedTwice = replacedOnce.replacingOccurrences(of: "Middle", with: "Next Middle")
queueReplaceAll()
queued.requestSave()
waitFor("native save after replacement") {
    queued.source?.length == replacedTwice.utf16.count && !queued.isEdited
}
guard try Data(contentsOf:commandURL) == bom + Data(replacedTwice.utf8) else { fail("Native save raced ahead of replacement") }
print("PASS native close and immediate save await in-flight regex replacements")
queued.window.performClose(nil)
waitFor("asynchronous close") { !queued.ready && queued.source == nil }
print("PASS queued native Save and Close, cancelled close, menu focus and disk cache release")

// Exercise native Cmd+V's byte supplier, using only a synthetic pasteboard
// value. The renderer receives each normalized chunk only after the host has
// written it. A save issued before the first chunk must include the final one.
let nativeURL = file.deletingLastPathComponent().appendingPathComponent("native-paste.md")
try bom.write(to:nativeURL)
let native = try DocumentWindow(server:server, url:nativeURL)
waitFor("native paste startup") { native.ready && native.loadingView.isHidden }
native.send(["type":"layout", "layout":"editor"])
waitFor("native paste focus") {
    evaluate(native, """
        const input = document.querySelector('.monaco-editor textarea');
        input?.focus();
        return !!input;
        """) && native.handlesEdit("paste")
}
guard !native.beginPaste(Data("small".utf8)), !native.handlesEdit("undo") else { fail("Ordinary editing should stay native") }
let rawPaste = String(repeating:"a", count:65531) + "\r\n" + String(repeating:"粘贴😀\r文\n", count:50000)
let normalizedPaste = String(repeating:"a", count:65531) + "\n" + String(repeating:"粘贴😀\n文\n", count:50000)
guard native.beginPaste(Data(rawPaste.utf8)) else { fail("Native transfer did not start") }
native.requestSave()
waitFor("native Cmd+V followed by save") { native.source?.length == normalizedPaste.utf16.count && !native.isEdited }
guard try Data(contentsOf:nativeURL) == bom + Data(normalizedPaste.utf8) else { fail("Native paste changed bytes") }
native.send(["type":"edit", "command":"undo"])
waitFor("native paste single undo") { native.source?.length == 0 && native.isEdited }
native.send(["type":"edit", "command":"redo"])
waitFor("native paste redo") { native.source?.length == normalizedPaste.utf16.count && !native.isEdited }
native.window.performClose(nil)
waitFor("native paste disposal") { !native.ready && native.source == nil }
print("PASS native menu paste streamed UTF-8, mixed endings, immediate save, one-step undo and redo")
