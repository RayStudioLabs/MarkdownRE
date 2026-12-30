import AppKit
import WebKit
import UniformTypeIdentifiers

let preferences = UserDefaults.standard

let languageNames: [(String, String)] = [("zh-Hans","简体中文"),("zh-Hant","繁體中文"),("en","English"),("de","Deutsch"),("fr","Français"),("es","Español"),("ja","日本語"),("ko","한국어"),("pt-BR","Português (Brasil)"),("it","Italiano")]
let translations: [String: [String: String]] = {
    let paths = [Bundle.main.resourceURL?.appendingPathComponent("web/locales.json"), URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("web-dist/locales.json")].compactMap { $0 }
    for path in paths {
        if let data = try? Data(contentsOf: path), let value = try? JSONDecoder().decode([String: [String: String]].self, from: data) { return value }
    }
    return [:]
}()
func resolvedLanguage(_ preference: String? = nil) -> String {
    let value = preference ?? preferences.string(forKey: "language") ?? "system"
    if languageNames.contains(where: { $0.0 == value }) { return value }
    for raw in Locale.preferredLanguages {
        let tag = raw.replacingOccurrences(of: "_", with: "-").lowercased()
        let parts = tag.split(separator: "-").map(String.init)
        guard let base = parts.first else { continue }
        if base == "zh" { return parts.contains("hant") ? "zh-Hant" : parts.contains("hans") ? "zh-Hans" : parts.contains(where: { ["tw","hk","mo"].contains($0) }) ? "zh-Hant" : "zh-Hans" }
        if base == "pt" { return "pt-BR" }
        if languageNames.contains(where: { $0.0 == base }) { return base }
    }
    return "en"
}
func tr(_ key: String) -> String { translations[resolvedLanguage()]?[key] ?? translations["en"]?[key] ?? key }

// Backgrounds match the iTerm2 color presets represented in the Web UI.
let nativeThemes: [String: (dark: Bool, rgb: (CGFloat, CGFloat, CGFloat))] = [
    "dark-background": (true, (0, 0, 0)),
    "light-background": (false, (255, 255, 255)),
    "smoooooth": (true, (21, 25, 31)),
    "solarized-dark": (true, (0, 43, 54)),
    "solarized-light": (false, (253, 246, 227)),
    "tango-dark": (true, (0, 0, 0)),
    "tango-light": (false, (255, 255, 255)),
]

// Core Graphics calls the consumer as PDF objects become available. Keep a
// write failure even if closePDF() later succeeds: it has no error result.
private final class PDFOutput {
    private let destination: URL, staging: URL, temporary: URL, file: FileHandle
    private let original: DocumentRevision?
    private(set) var failure: Error?
    private var pending = Data()

    // Core Graphics can issue many tiny writes per object. Coalesce those
    // callbacks, but send larger blocks straight to disk without copying.
    private func write(_ bytes: UnsafeRawBufferPointer) throws {
        let limit = 16 * 1024
        if bytes.count + pending.count > limit { try flush() }
        if bytes.count >= limit { try file.write(contentsOf: bytes) }
        else { pending.append(contentsOf: bytes) }
    }
    private func flush() throws {
        guard !pending.isEmpty else { return }
        try file.write(contentsOf: pending)
        pending.removeAll(keepingCapacity: true)
    }

    init(_ destination: URL) throws {
        self.destination = destination
        let fm = FileManager.default
        original = DocumentRevision(destination)
        if original != nil {
            let attributes = try fm.attributesOfItem(atPath: destination.path)
            guard attributes[.type] as? FileAttributeType == .typeRegular else { throw CocoaError(.fileWriteUnknown) }
        }
        staging = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destination, create: true)
        temporary = staging.appendingPathComponent("document.pdf")
        do {
            guard fm.createFile(atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
            file = try FileHandle(forWritingTo: temporary)
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }
    deinit {
        try? file.close()
        try? FileManager.default.removeItem(at: staging)
    }
    func context(media: CGRect) throws -> CGContext {
        var callbacks = CGDataConsumerCallbacks(putBytes: { info, bytes, count in
            let output = Unmanaged<PDFOutput>.fromOpaque(info!).takeUnretainedValue()
            guard output.failure == nil else { return 0 }
            do {
                try output.write(UnsafeRawBufferPointer(start: bytes, count: count))
                return count
            } catch {
                output.failure = error
                return 0
            }
        }, releaseConsumer: { info in Unmanaged<PDFOutput>.fromOpaque(info!).release() })
        let retained = Unmanaged.passRetained(self)
        guard let consumer = CGDataConsumer(info: retained.toOpaque(), cbks: &callbacks) else {
            retained.release()
            throw CocoaError(.fileWriteUnknown)
        }
        var box = media
        guard let context = CGContext(consumer: consumer, mediaBox: &box, nil) else { throw CocoaError(.fileWriteUnknown) }
        return context
    }
    func commit() throws {
        if let failure = failure { throw failure }
        try flush()
        try file.synchronize()
        try file.close()
        let fm = FileManager.default
        guard original == DocumentRevision(destination) else { throw CocoaError(.fileWriteFileExists) }
        if original == nil {
            try fm.moveItem(at: temporary, to: destination)
        } else {
            _ = try fm.replaceItemAt(destination, withItemAt: temporary)
        }
    }
}

// Print one bounded Markdown batch at a time. The separate WebView is released
// after drawing the batch, so its history cannot pin earlier HTML or images.
final class PDFExporter: NSObject, WKNavigationDelegate {
    private let editor: WKWebView, base: URL, destination: URL
    private var web: WKWebView?
    private var output: PDFOutput?
    private var context: CGContext?
    private var completion: ((Result<Void, Error>) -> Void)?
    private let pageWidth: CGFloat = 595.28, pageHeight: CGFloat = 841.89, margin: CGFloat = 48
    private var width: CGFloat { floor(pageWidth - margin * 2) }
    private struct Sheet {
        let header: CGRect?, body: CGRect
    }
    private var sheets: [Sheet] = []

    init(editor: WKWebView, base: URL, destination: URL, completion: @escaping (Result<Void, Error>) -> Void) {
        self.editor = editor
        self.base = base
        self.destination = destination
        self.completion = completion
    }
    func begin() {
        do {
            let output = try PDFOutput(destination)
            context = try output.context(media: CGRect(x: 0, y: 0, width: pageWidth, height: pageHeight))
            self.output = output
        } catch { finish(.failure(error)); return }
        editor.callAsyncJavaScript("return await window.beginPDFExport()", arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self = self, self.completion != nil else { return }
            do {
                guard try result.get() as? Bool == true else { self.fail(tr("pdfContentFailed")); return }
                self.nextBatch()
            } catch { self.finish(.failure(error)) }
        }
    }
    private func releaseBatch() {
        web?.navigationDelegate = nil
        web?.stopLoading()
        web = nil
        sheets = []
    }
    private func nextBatch() {
        releaseBatch()
        editor.callAsyncJavaScript("return await window.nextPDFExport()", arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self = self, self.completion != nil else { return }
            do {
                guard let batch = try result.get() as? [String: Any], let done = batch["done"] as? Bool else {
                    self.fail(tr("pdfContentFailed")); return
                }
                if done {
                    guard let output = self.output else { throw CocoaError(.fileWriteUnknown) }
                    self.context?.closePDF()
                    self.context = nil
                    try output.commit()
                    self.finish(.success(()))
                    return
                }
                guard let html = batch["html"] as? String else { self.fail(tr("pdfContentFailed")); return }
                let view = WKWebView(frame: NSRect(x: 0, y: 0, width: self.width, height: 746))
                self.web = view
                view.navigationDelegate = self
                guard view.loadHTMLString(html, baseURL: self.base) != nil else { self.fail(tr("pdfContentFailed")); return }
            } catch { self.finish(.failure(error)) }
        }
    }
    func cancel() { finish(.failure(CocoaError(.userCancelled))) }
    private func finish(_ result: Result<Void, Error>) {
        guard let completion = completion else { return }
        self.completion = nil
        releaseBatch()
        context?.closePDF()
        context = nil
        output = nil
        editor.evaluateJavaScript("window.finishPDFExport?.()")
        completion(result)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(.failure(error)) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(.failure(error)) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail(tr("pdfContentFailed")) }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let script = """
        await Promise.all(Array.from(document.images, image => image.complete ? Promise.resolve() :
          Promise.race([new Promise(resolve => { image.addEventListener('load', resolve, {once:true}); image.addEventListener('error', resolve, {once:true}); }), new Promise(resolve => setTimeout(resolve, 10000))])));
        if (document.fonts?.ready) await document.fonts.ready;
        const spans = [];
        const walker = document.createTreeWalker(document.querySelector('#preview'), NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const range = document.createRange(); range.selectNodeContents(walker.currentNode);
          for (const r of range.getClientRects()) if (r.height > 0) spans.push([r.top, r.bottom]);
        }
        for (const e of document.querySelectorAll('#preview img, #preview svg, #preview tr, #preview hr')) {
          const r = e.getBoundingClientRect(); if (r.height > 0) spans.push([r.top, r.bottom]);
        }
        const tables = Array.from(document.querySelectorAll('#preview table')).map(table => {
          const bounds = table.getBoundingClientRect();
          const head = table.tHead?.getBoundingClientRect();
          const firstRow = table.tBodies[0]?.rows[0]?.getBoundingClientRect();
          return head && firstRow ? [bounds.top, bounds.bottom, head.bottom, firstRow.bottom] : null;
        }).filter(Boolean);
        const blocks = Array.from(document.querySelector('#preview').children);
        const headings = blocks.flatMap((heading, index) => {
          if (!/^H[1-6]$/.test(heading.tagName)) return [];
          const top = heading.getBoundingClientRect().top;
          const level = Number(heading.tagName[1]);
          let last = heading, next = null, firstNested = -1, sectionEnd = blocks.length;
          for (let i = index + 1; i < blocks.length; i++) {
            const element = blocks[i];
            if (/^H[1-6]$/.test(element.tagName)) {
              if (Number(element.tagName[1]) <= level) { sectionEnd = i; break; }
              if (firstNested < 0) firstNested = i;
            }
            if (element.getBoundingClientRect().height > 0) { if (!next) next = element; last = element; }
          }
          const bottom = last.getBoundingClientRect().bottom;
          let keep = heading.getBoundingClientRect().bottom;
          if (next) {
            const rect = next.getBoundingClientRect();
            if (next.tagName === 'TABLE') {
              const row = next.tBodies[0]?.rows[0]?.getBoundingClientRect();
              keep = rect.bottom - top <= 745 ? rect.bottom : (row?.bottom ?? rect.bottom);
            } else keep = rect.top + Math.min(rect.height, 60);
          }
          if (firstNested >= 0) {
            const childLevel = Number(blocks[firstNested].tagName[1]);
            let childLast = blocks[firstNested], childOpening = null;
            for (let i = firstNested + 1; i < sectionEnd; i++) {
              const element = blocks[i];
              if (/^H[1-6]$/.test(element.tagName) && Number(element.tagName[1]) <= childLevel) break;
              const rect = element.getBoundingClientRect();
              if (rect.height > 0) { if (!childOpening) childOpening = element; childLast = element; }
            }
            const childBottom = childLast.getBoundingClientRect().bottom;
            let nestedKeep = childBottom;
            if (nestedKeep - top > 745 && childOpening) {
              const rect = childOpening.getBoundingClientRect();
              nestedKeep = childOpening.tagName === 'TABLE'
                ? (childOpening.tBodies[0]?.rows[0]?.getBoundingClientRect().bottom ?? rect.bottom)
                : rect.top + Math.min(rect.height, 60);
            }
            if (nestedKeep - top <= 745) keep = Math.max(keep, nestedKeep);
          }
          return [[top, bottom, keep]];
        });
        // scrollHeight includes the empty viewport and trailing margins. Even
        // a fractional excess over the printable height creates a blank sheet.
        const bottom = document.querySelector('#preview').getBoundingClientRect().bottom;
        return { height: Math.max(1, bottom), spans, tables, headings };
        """
        webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self = self, let web = self.web else { return }
            switch result {
            case .failure(let error): self.finish(.failure(error))
            case .success(let value):
                guard let metrics = value as? [String: Any], let height = metrics["height"] as? Double, height.isFinite, height > 0,
                      let spans = metrics["spans"] as? [[Double]], let tables = metrics["tables"] as? [[Double]],
                      let headings = metrics["headings"] as? [[Double]] else { self.fail(tr("previewMeasureFailed")); return }
                self.layout(height: CGFloat(height), spans: spans, tables: tables, headings: headings)
                web.setFrameSize(NSSize(width: self.width, height: max(746, ceil(height))))
                self.capture(0)
            }
        }
    }
    private func fail(_ message: String) {
        finish(.failure(NSError(domain: "MarkdownRE.PDF", code: 1, userInfo: [NSLocalizedDescriptionKey: message])))
    }
    private func layout(height: CGFloat, spans: [[Double]], tables: [[Double]], headings: [[Double]]) {
        let available = pageHeight - margin * 2
        var start: CGFloat = 0
        while start < height {
            let continued = tables.first { table in
                table.count == 4 && Double(start) >= table[2] - 0.5 && Double(start) < table[1] - 0.5
            }
            let headerHeight = continued.map { CGFloat($0[2] - $0[0]) } ?? 0
            let repeatedHeight = headerHeight < available - 40 ? headerHeight : 0
            var end = min(start + available - repeatedHeight, height)
            if end < height {
                // A table that fits on a page moves intact; a long table starts only
                // when its first body row fits alongside the header.
                for table in tables where table.count == 4 {
                    let top = CGFloat(table[0]), bottom = CGFloat(table[1]), firstRowBottom = CGFloat(table[3])
                    if top > start + 2 && top < end && bottom > end &&
                        (bottom - top <= available || firstRowBottom > end) { end = top - 1 }
                }
                // Avoid cutting text lines and reasonably sized pictures/table rows.
                for _ in 0..<100 {
                    let crossing = spans.compactMap { pair -> CGFloat? in
                        guard pair.count == 2, pair[0] < Double(end), pair[1] > Double(end), pair[1] - pair[0] < Double(available) else { return nil }
                        return CGFloat(pair[0])
                    }.min()
                    guard let boundary = crossing, boundary > start + 40 else { break }
                    end = boundary
                }
                // A nearby line or image can move the break back into the first
                // row, so check again after adjusting the proposed boundary.
                for table in tables where table.count == 4 {
                    let top = CGFloat(table[0]), firstRowBottom = CGFloat(table[3])
                    if top > start + 2 && top < end && firstRowBottom > end { end = top - 1 }
                }
                // Keep a section together when it fits on a page; for longer
                // sections, at least keep the heading with its opening content.
                // Walk backwards so moving a nested heading also pulls its
                // parent heading along when they were consecutive.
                for heading in headings.reversed() where heading.count == 3 {
                    let top = CGFloat(heading[0]), bottom = CGFloat(heading[1]), opening = CGFloat(heading[2])
                    let required = bottom - top <= available ? bottom : opening
                    if top > start + 2 && top < end && required > end { end = top - 1 }
                }
                // WebKit emits a line's entire text even when only a fraction
                // of its top pixel intersects the capture rect. Prefer a shared
                // integral cut in the whitespace between adjacent lines.
                var above = start, below = height
                for span in spans where span.count == 2 {
                    if span[0] < end { above = max(above, span[1]) }
                    else { below = min(below, span[0]) }
                }
                // A leading heading can have a collapsed CSS margin.
                // If a keep-together break landed before the first visible
                // item, advance over the margin without emitting a sheet.
                if start == 0 && above == start && below < height {
                    start = end
                    continue
                }
                let gap = floor((above + below) / 2)
                if gap > max(above, start + 40) && gap < end { end = max(gap, floor(end) - 10) }
            }
            let header = repeatedHeight > 0 ? continued.map {
                CGRect(x: 0, y: CGFloat($0[0]), width: width, height: repeatedHeight)
            } : nil
            sheets.append(Sheet(header: header, body: CGRect(x: 0, y: start, width: width, height: end - start)))
            start = end
        }
    }

    // Capture only the current page, plus a small repeated table header when
    // necessary. Drawing the entire tall document under a clip on every page
    // would duplicate off-page text, fonts and images in the output.
    private func capture(_ number: Int, headerData: Data? = nil) {
        guard let web = web else { return }
        guard number < sheets.count else { nextBatch(); return }
        let sheet = sheets[number]
        let needHeader = sheet.header != nil && headerData == nil
        let config = WKPDFConfiguration()
        config.rect = (needHeader ? sheet.header! : sheet.body).integral
        web.createPDF(configuration: config) { [weak self] result in
            guard let self = self, let context = self.context else { return }
            do {
                let data = try result.get()
                if needHeader { self.capture(number, headerData: data); return }
                try autoreleasepool {
                    context.beginPDFPage(nil)
                    defer { context.endPDFPage() }
                    if let header = sheet.header, let headerData = headerData {
                        try self.draw(headerData, in: context, rect: header, offset: 0)
                    }
                    try self.draw(data, in: context, rect: sheet.body, offset: sheet.header?.height ?? 0)
                }
                if let error = self.output?.failure { throw error }
                self.capture(number + 1)
            } catch { self.finish(.failure(error)) }
        }
    }
    private func draw(_ data: Data, in context: CGContext, rect: CGRect, offset: CGFloat) throws {
        guard let provider = CGDataProvider(data: data as CFData), let source = CGPDFDocument(provider),
              let page = source.page(at: 1) else {
            throw NSError(domain: "MarkdownRE.PDF", code: 2, userInfo: [NSLocalizedDescriptionKey: tr("pdfReadFailed")])
        }
        // WebKit captures integral bounds. Clip away sub-pixel overlap using
        // the original CSS coordinates, with the PDF origin at bottom left.
        let bottom = pageHeight - margin - offset - rect.height
        context.saveGState()
        context.clip(to: CGRect(x: margin, y: bottom, width: width, height: rect.height))
        context.translateBy(x: margin, y: bottom - (rect.integral.maxY - rect.maxY))
        context.drawPDFPage(page)
        context.restoreGState()
    }
}

final class SaveFormatChooser: NSObject {
    let panel: NSSavePanel
    let view = NSView(frame: NSRect(x: 0, y: 0, width: 340, height: 32))
    let popup = NSPopUpButton(frame: NSRect(x: 76, y: 2, width: 230, height: 26), pullsDown: false)
    init(panel: NSSavePanel) {
        self.panel = panel
        super.init()
        let label = NSTextField(labelWithString: tr("fileFormat"))
        label.frame = NSRect(x: 0, y: 6, width: 76, height: 20)
        popup.addItems(withTitles: ["Markdown (.md)", "PDF (.pdf)"])
        popup.target = self; popup.action = #selector(changed(_:))
        view.addSubview(label); view.addSubview(popup)
        panel.accessoryView = view
        panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText]
    }
    @objc private func changed(_ sender: NSPopUpButton) {
        let ext = sender.indexOfSelectedItem == 1 ? "pdf" : "md"
        panel.allowedContentTypes = ext == "pdf" ? [.pdf] : [UTType(filenameExtension: "md") ?? .plainText]
        panel.nameFieldStringValue = (panel.nameFieldStringValue as NSString).deletingPathExtension + "." + ext
    }
}

// A tab keeps its WebView, undo history and resource ID across window moves.
final class DocumentGroup: NSObject, NSWindowDelegate {
    let window = NSWindow(contentRect:NSRect(x:0,y:0,width:1100,height:750),
                          styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
    private(set) var tabs: [DocumentWindow] = []
    private(set) weak var selected: DocumentWindow?
    // Selection changes immediately. While a new WebView starts, the last
    // painted view keeps the tab strip in place and masks its old document.
    private(set) weak var displayed: DocumentWindow?
    private var draggingTab = false
    weak var owner: AppDelegate?
    private var moveTimer: Timer?

    override init() {
        super.init()
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.minSize = NSSize(width:600,height:400)
        window.center()
        window.titlebarAppearsTransparent = true
        window.setFrameAutosaveName("DocumentWindow")
        window.delegate = self
    }

    func attach(_ doc: DocumentWindow, at index: Int? = nil) {
        doc.group = self
        tabs.insert(doc, at:index ?? tabs.count)
        doc.container.frame = window.contentView!.bounds
        doc.container.isHidden = true
        window.contentView!.addSubview(doc.container)
    }

    func select(_ doc: DocumentWindow) {
        guard tabs.contains(doc) else { return }
        doc.loadIfNeeded()
        if selected !== doc {
            selected?.showRequested = false
            selected = doc
            if doc.hasFrame || displayed?.hasFrame != true {
                display(doc)
            } else {
                window.makeFirstResponder(nil)
            }
        }
        owner?.lastGroup = self
        owner?.updateEditTargets()
        owner?.workspaceChanged()
        refresh()
    }

    private func display(_ doc: DocumentWindow) {
        guard selected === doc else { return }
        if displayed !== doc {
            if draggingTab { highlight(nil); draggingTab = false }
            displayed?.container.isHidden = true
            displayed = doc
            doc.container.isHidden = false
        }
        window.makeFirstResponder(doc.pendingRestore == nil || doc.restoreFailed ? doc.web : nil)
    }

    fileprivate func displayReadyTab() {
        // Keep the view that owns pointer capture until it receives the drop.
        guard !draggingTab, let selected, selected !== displayed, selected.hasFrame else { return }
        display(selected)
    }

    func refresh() {
        guard let current = selected else { return }
        window.title = current.name
        window.isDocumentEdited = current.isEdited
        window.representedURL = current.url
        let items: [[String: Any]] = tabs.map { ["id":$0.tabID, "name":$0.name, "dirty":$0.isEdited] }
        var message: [String:Any] = ["type":"tabs", "items":items, "active":current.tabID]
        current.send(message)
        if let displayed, displayed !== current {
            message["pending"] = true
            displayed.send(message)
        }
    }

    private func remove(_ docs: [DocumentWindow]) {
        let index = tabs.firstIndex(of: docs[0])!
        for doc in docs {
            doc.showRequested = false
            if displayed === doc {
                displayed = nil
                if draggingTab { highlight(nil); draggingTab = false }
            }
            doc.container.removeFromSuperview()
        }
        tabs.removeAll { docs.contains($0) }
        if tabs.isEmpty {
            selected = nil
            window.close()
        } else if let current = selected, tabs.contains(current) {
            if displayed == nil { display(current) }
            refresh()
        } else {
            tabs[min(index,tabs.count - 1)].show()
        }
    }

    func closeTab(_ doc: DocumentWindow) {
        guard tabs.contains(doc) else { return }
        // Closing a tab explicitly, including the very last one, removes it
        // from the session. The native window close button has its own path.
        if doc.needsRestoreForClose {
            doc.whenLoaded { [weak self, weak doc] in
                if let doc { self?.closeTab(doc) }
            }
            return
        }
        DocumentWindow.afterEdits([doc], closing:true) {
            guard self.tabs.contains(doc), DocumentWindow.confirmClosing([doc]) else { return false }
            self.remove([doc])
            doc.dispose()
            return true
        }
    }

    func removeUnavailable(_ doc: DocumentWindow) {
        guard tabs.contains(doc) else { return }
        remove([doc])
        doc.dispose()
    }

    private func reorder(_ doc: DocumentWindow, at slot: Int) {
        guard let from = tabs.firstIndex(of:doc), (0...tabs.count).contains(slot) else { return }
        let to = slot > from ? slot - 1 : slot
        guard from != to else { return }
        // Keep the same document and WebView, including pending edits and undo.
        tabs.remove(at:from)
        tabs.insert(doc, at:to)
        doc.show()
    }

    func transfer(_ doc: DocumentWindow, all: Bool, to destination: DocumentGroup, at slot: Int? = nil) {
        guard destination !== self, tabs.contains(doc) else { return }
        let moving = all ? tabs : [doc]
        let focus = all ? selected ?? doc : doc
        let index = slot ?? destination.tabs.count
        destination.owner = owner
        remove(moving)
        for (offset, tab) in moving.enumerated() { destination.attach(tab, at:index + offset) }
        focus.applyTheme(preferences.string(forKey:"theme") ?? "solarized-light")
        focus.show()
    }

    private weak var highlighted: DocumentWindow?
    private var highlightedX: CGFloat?
    private func highlight(_ target: DocumentWindow?, x: CGFloat? = nil) {
        guard target !== highlighted || x != highlightedX else { return }
        if target !== highlighted { highlighted?.send(["type":"tabTarget", "show":false]) }
        highlighted = target
        highlightedX = x
        var message: [String:Any] = ["type":"tabTarget", "show":true]
        if let x { message["x"] = x }
        target?.send(message)
    }

    // Match the shared #tab-bar height, in AppKit points at 100% zoom.
    private func overStrip(_ point: NSPoint) -> Bool {
        window.frame.contains(point) && point.y >= window.contentLayoutRect.maxY + window.frame.minY - 34
    }

    // Fractions of the strip width match the scrolled layout sent by tabs.js.
    // Dropping over the document instead of the strip appends to the group.
    private func stripX(at point: NSPoint) -> CGFloat? {
        guard overStrip(point) else { return nil }
        return (point.x - window.frame.minX) / window.frame.width
    }

    private func insertionIndex(at point: NSPoint) -> Int {
        guard let x = stripX(at:point), let layout = displayed?.tabLayout,
              layout.count == tabs.count else { return tabs.count }
        let slot = ((x - layout.start) / layout.step).rounded()
        return Int(max(0,min(CGFloat(tabs.count),slot)))
    }

    private func target(at point: NSPoint, titleBar: Bool) -> DocumentGroup? {
        for other in NSApp.orderedWindows where other.isVisible && !other.isMiniaturized && other.frame.contains(point) {
            if other === window {
                if titleBar { continue }
                return nil
            }
            guard let target = other.delegate as? DocumentGroup else { return nil }
            return !titleBar || target.overStrip(point) ? target : nil
        }
        return nil
    }

    func drag(_ action: String, doc: DocumentWindow, all: Bool, index: Int? = nil) {
        let point = NSEvent.mouseLocation
        switch action {
        case "start", "move":
            guard action == "start" || draggingTab else { return }
            draggingTab = true
            let other = target(at:point, titleBar:false)
            highlight(other?.displayed, x:other?.stripX(at:point))
        case "cancel", "end":
            guard draggingTab else { return }
            draggingTab = false
            highlight(nil)
            if action == "end" {
                if let index {
                    if !all { reorder(doc, at:index) }
                } else { drop(doc, all:all, at:point) }
            }
            displayReadyTab()
        default: break
        }
    }

    func drop(_ doc: DocumentWindow, all: Bool, at point: NSPoint, titleBar: Bool = false) {
        highlight(nil)
        if let other = target(at:point, titleBar:titleBar) {
            transfer(doc, all:all, to:other, at:other.insertionIndex(at:point))
            return
        }
        if overStrip(point) {
            if !all { reorder(doc, at:insertionIndex(at:point)) }
            return
        }
        guard !titleBar else { return }
        let destination = all || tabs.count == 1 ? self : DocumentGroup()
        let frame = window.frame
        let screen = NSScreen.screens.first { $0.frame.contains(point) }
        let proposed = NSRect(x:point.x - frame.width/2, y:point.y - frame.height + 40,
                              width:frame.width, height:frame.height)
        if destination !== self || !window.styleMask.contains(.fullScreen) {
            destination.window.setFrame(destination.window.constrainFrameRect(proposed, to:screen), display:true)
        }
        transfer(doc, all:all, to:destination)
    }

    func windowDidBecomeKey(_ notification: Notification) {
        owner?.lastGroup = self
        owner?.updateEditTargets()
        owner?.workspaceChanged()
    }
    func windowDidResignKey(_ notification: Notification) { owner?.updateEditTargets(reset: true) }
    func windowDidResize(_ notification: Notification) { owner?.workspaceChanged() }
    func windowDidMove(_ notification: Notification) { owner?.workspaceChanged() }

    func windowWillMove(_ notification: Notification) {
        guard NSEvent.pressedMouseButtons & 1 != 0, moveTimer == nil else { return }
        // AppKit tracks the title-bar drag in its own event loop.
        let timer = Timer(timeInterval: 0.05, repeats:true) { [weak self] timer in
            if NSEvent.pressedMouseButtons & 1 != 0 {
                let point = NSEvent.mouseLocation
                let other = self?.target(at:point, titleBar:true)
                self?.highlight(other?.displayed, x:other?.stripX(at:point))
                return
            }
            timer.invalidate()
            self?.moveTimer = nil
            guard let self = self, let doc = self.selected else { return }
            self.drop(doc, all:true, at:NSEvent.mouseLocation, titleBar:true)
        }
        moveTimer = timer
        RunLoop.main.add(timer, forMode:.common)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if let owner, owner.preservesLastWindow(self) {
            owner.closeLastWindow(self)
            return false
        }
        // Saving a still-lazy draft needs its contents and original encoding.
        // Resolve one at a time, and stop if the user rearranges the group.
        if let pending = tabs.first(where: \.needsRestoreForClose) {
            let order = tabs.map(\.tabID)
            pending.whenLoaded { [weak self] in
                guard let self, self.tabs.map(\.tabID) == order else { return }
                self.window.performClose(nil)
            }
            return false
        }
        let closing = tabs
        return DocumentWindow.afterEdits(closing, closing:true, deferred: { approved in
            // close() bypasses windowShouldClose, which already ran here.
            if approved { sender.close() }
        }) {
            self.tabs == closing && DocumentWindow.confirmClosing(closing) && self.tabs == closing
        } ?? false
    }

    func windowWillClose(_ notification: Notification) {
        highlight(nil)
        moveTimer?.invalidate()
        selected = nil
        displayed = nil
        tabs.forEach { $0.dispose() }
        tabs.removeAll()
    }
}

// NSString ranges and Monaco change offsets both count UTF-16 code units.
// Keep the saved snapshot immutable and allocate the working copy lazily.
final class DocumentBuffer {
    private var saved: NSString = ""
    private var working: NSMutableString?
    private(set) var needsResync = false
    var isEdited: Bool { needsResync || working != nil }
    var savedText: String { saved as String }
    var text: String { (working ?? saved) as String }

    func reset(to value: String) {
        saved = value as NSString
        working = nil
        needsResync = false
    }

    func change(_ message: [String: Any]) {
        if let value = message["text"] as? String {
            working = saved.isEqual(to: value) ? nil : NSMutableString(string: value)
            needsResync = false
        } else if !needsResync {
            needsResync = !apply(message)
        }
    }

    static func number(_ value: Any?) -> Int? {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
              let count = n as? Int, count >= 0 else { return nil }
        return count
    }

    private func apply(_ message: [String: Any]) -> Bool {
        let source: NSString = working ?? saved
        func boundary(_ index: Int) -> Bool {
            index == source.length || !(0xdc00...0xdfff).contains(source.character(at: index))
        }
        guard Self.number(message["beforeLength"]) == source.length,
              let length = Self.number(message["length"]),
              let changes = message["changes"] as? [[String: Any]], !changes.isEmpty else { return false }
        // Validate the entire batch before touching the live buffer. Offsets
        // are descending and relative to the same pre-edit document.
        var edits: [(NSRange, String)] = []
        var cursor = source.length, expected = cursor
        for change in changes {
            guard let start = Self.number(change["rangeOffset"]), let count = Self.number(change["rangeLength"]),
                  count <= cursor - start, boundary(start), boundary(start + count),
                  let value = change["text"] as? String, !value.utf8.contains(13) else { return false }
            edits.append((NSRange(location: start, length: count), value))
            expected += value.utf16.count - count
            cursor = start
        }
        guard expected == length else { return false }

        let result: NSMutableString
        if edits.count == 1 && edits[0].0.length == source.length {
            // Select-all paste (including into an empty document).
            result = NSMutableString(string: edits[0].1)
        } else if edits.count == 1 {
            result = working ?? NSMutableString(string: savedText)
            result.replaceCharacters(in: edits[0].0, with: edits[0].1)
        } else {
            // A large replace-all must not repeatedly move the entire suffix.
            result = NSMutableString(capacity: length)
            cursor = 0
            for (range, value) in edits.reversed() {
                result.append(source.substring(with: NSRange(location: cursor, length: range.location - cursor)))
                result.append(value)
                cursor = NSMaxRange(range)
            }
            result.append(source.substring(from: cursor))
        }
        // Exact UTF-16 comparison, and only when undo could have reached the saved size.
        working = length == saved.length && result.isEqual(saved) ? nil : result
        return true
    }
}

extension DocumentDecoder.Failure: LocalizedError {
    var errorDescription: String? {
        switch self {
        case .invalidEncoding: return tr("encodingError")
        case .mixedNewlines: return tr("mixedNewlines")
        }
    }
}

final class DocumentWindow: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let id = UUID().uuidString
    let tabID = UUID().uuidString
    fileprivate var tabLayout: (start:CGFloat, step:CGFloat, count:Int)?
    let server: ResourceServer
    fileprivate(set) var group: DocumentGroup
    var window: NSWindow { group.window }
    let container = NSView(frame:.zero)
    var name: String { url?.lastPathComponent ?? (tr("untitled") + ".md") }
    private(set) lazy var web = makeWebView()
    private(set) var layout = "preview"
    private(set) var pendingRestore: WorkspaceTab?
    private var restoring = false
    private(set) var restoreFailed = false
    private var recovered = false
    private var contentToken = UUID()
    private var background = false
    private var onLoad: [() -> Void] = []
    private var notice: (String, String)?
    private var started = false
    let loadingView: NSView
    var url: URL?
    private let buffer = DocumentBuffer()
    private let sourceQueue = DispatchQueue(label: "MarkdownRE.document", qos: .userInitiated)
    private(set) var source: DocumentCache?
    // A failed append must not let a following save or close silently accept
    // a partial document. Retries restore the exact same version sequence.
    private var rejectedEdit: (id: String, through: Int)?
    private var copyRequest: Int?
    private var pendingPaste: ClipboardPaste?
    private var sourceFocused = false
    private var sourceHistory = false
    private var editorActive = false
    private var commandPending = false
    private var closingToken: String?
    private var changedAfterCheckpoint = false
    private var checkpoint: (token: String, timer: Timer, reply: (Bool) -> Void)?
    private var reloading = false
    private var changedDuringReload = false
    var text: String {
        get { (try? source?.materialize()) ?? buffer.text }
        set {
            if let snapshot = source {
                guard let original = try? snapshot.savedText() else { return }
                setDocument(.text(original, format, revision))
            }
            buffer.change(["text": newValue])
            contentChanged()
        }
    }
    var savedText: String { (try? source?.savedText()) ?? buffer.savedText }
    var isEdited: Bool { restoreFailed || (pendingRestore?.modified ?? (recovered || rejectedEdit != nil || (source?.isEdited ?? buffer.isEdited))) }
    private var format = DocumentDecoder(header: Data())
    private var revision: DocumentRevision?
    var ready = false
    fileprivate var hasFrame: Bool { loadingView.isHidden || loadingView.layer?.contents != nil }
    fileprivate var showRequested = false
    var closed: (() -> Void)?
    private var pdfExporter: PDFExporter?

    init(server: ResourceServer, url: URL?, group: DocumentGroup = DocumentGroup(), prepared: DocumentSource? = nil,
         restoring tab: WorkspaceTab? = nil) throws {
        self.group = group
        self.server = server
        self.url = url
        loadingView = NSView(frame:.zero)
        super.init()
        if let tab {
            pendingRestore = tab
            contentToken = tab.token
            layout = WorkspaceTab.layouts.contains(tab.layout) ? tab.layout : "preview"
        } else if let url {
            setDocument(try prepared ?? DocumentSource.read(url))
        }
        container.autoresizingMask = [.width, .height]
        loadingView.autoresizingMask = [.width, .height]
        loadingView.wantsLayer = true
        container.addSubview(loadingView)
        group.attach(self)
        if tab == nil {
            startWeb()
            group.select(self)
        }
    }

    private func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        let controller = WKUserContentController()
        let savedTheme = preferences.string(forKey: "theme") ?? "solarized-light"
        let legacyTheme = savedTheme == "dark" ? "solarized-dark" : (savedTheme == "light" ? "solarized-light" : savedTheme)
        let themeID = nativeThemes[legacyTheme] == nil ? "solarized-light" : legacyTheme
        let initialTheme = nativeThemes[themeID]!
        let rgb = initialTheme.rgb
        let initialScript = """
            window.__markdownREInitialTheme = '\(themeID)';
            window.__markdownREInitialLanguage = '\(resolvedLanguage())';
            document.documentElement.dataset.theme = '\(initialTheme.dark ? "dark" : "light")';
            document.documentElement.style.setProperty('--background', 'rgb(\(Int(rgb.0)), \(Int(rgb.1)), \(Int(rgb.2)))');
            """
        controller.addUserScript(WKUserScript(source: initialScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        configuration.userContentController = controller
        let view = WKWebView(frame:.zero, configuration:configuration)
        controller.add(self, name:"app")
        return view
    }

    private func startWeb() {
        started = true
        web.navigationDelegate = self
        web.frame = container.bounds
        web.autoresizingMask = [.width, .height]
        loadingView.frame = container.bounds
        container.addSubview(web, positioned:.below, relativeTo:loadingView)
        if group.selected === self && group.displayed === self { window.makeFirstResponder(web) }
        applyTheme(preferences.string(forKey: "theme") ?? "solarized-light")
        server.setFolder(url?.deletingLastPathComponent(), for:id)
        web.load(URLRequest(url:URL(string:server.origin)!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self = self, !self.loadingView.isHidden, self.showRequested else { return }
            self.reveal()
            self.showError(tr("editorFailed"))
        }
    }
    fileprivate func loadIfNeeded() {
        guard let tab = pendingRestore, !restoring, !restoreFailed, let owner = group.owner else { return }
        restoring = true
        owner.restoreTab(self, from: tab)
    }

    fileprivate var needsRestoreForClose: Bool {
        guard let tab = pendingRestore, !restoreFailed else { return false }
        if tab.modified || restoring { return true }
        // A formerly clean tab can now hold the only readable copy.
        guard tab.body != nil, let url = tab.url else { return false }
        return tab.revision == nil || DocumentRevision(url) != tab.revision
    }

    fileprivate func whenLoaded(_ action: @escaping () -> Void) {
        if restoreFailed { return }
        if pendingRestore == nil { action(); return }
        onLoad.append(action)
        loadIfNeeded()
    }

    fileprivate func showUnavailable() {
        restoring = false
        restoreFailed = true
        onLoad.removeAll()
        if !started { startWeb() }
        else if ready { send(["type":"workspaceUnavailable"]) }
        group.refresh()
    }

    fileprivate func finishRestore(_ loaded: RestoredDocument, from tab: WorkspaceTab) throws {
        setDocument(loaded.source)
        if loaded.recovered {
            format = try DocumentDecoder(restoring: tab.mark, newline: tab.newline)
            revision = tab.revision
            recovered = true
        } else if revision != tab.revision || loaded.notice != nil {
            contentToken = UUID()
        }
        pendingRestore = nil
        restoring = false
        restoreFailed = false
        if let key = loaded.notice { showNotice(key, detail:name) }
        if !started { startWeb() }
        else if ready { loadIntoWeb() }
        group.refresh()
        group.owner?.workspaceChanged()
        let callbacks = onLoad
        onLoad.removeAll()
        for callback in callbacks { callback() }
    }

    fileprivate func showNotice(_ key: String, detail: String = "") {
        notice = (key, detail)
        if ready {
            send(["type":"workspaceNotice", "key":key, "detail":detail])
        }
    }

    fileprivate func clearNotice(_ key: String) {
        guard notice?.0 == key else { return }
        notice = nil
        if ready { send(["type":"workspaceNotice", "clear":key]) }
    }

    private func clearRecoveryNotice() {
        clearNotice("workspaceRecovered")
        clearNotice("workspaceConflict")
    }

    private func contentChanged() {
        contentToken = UUID()
        group.owner?.workspaceChanged(editing:true)
    }

    fileprivate func workspaceTab() throws -> WorkspaceTab {
        if let tab = pendingRestore { return tab }
        guard rejectedEdit == nil, !buffer.needsResync else { throw CocoaError(.fileWriteUnknown) }
        var tab = WorkspaceTab(token:contentToken, path:url?.path, layout:layout, modified:isEdited,
                               mark:format.byteOrderMark, newline:format.newline, revision:revision)
        if isEdited || url != nil {
            if let source { tab.payload = .paged(source.snapshot) }
            else { tab.payload = .small(buffer.text) }
        }
        return tab
    }

    private func setDocument(_ input: DocumentSource) {
        clearRecoveryNotice()
        recovered = false
        rejectedEdit = nil
        copyRequest = nil
        pendingPaste = nil
        sourceFocused = false
        sourceHistory = false
        group.owner?.updateEditTargets()
        switch input {
        case .preview(let snapshot):
            source = snapshot
            format = snapshot.format
            revision = snapshot.revision
            buffer.reset(to: "")
        case .text(let contents, let decoder, let stamp):
            source = nil
            format = decoder
            revision = stamp
            buffer.reset(to: contents)
        }
    }

    private func checkSync() -> Bool {
        if rejectedEdit != nil { showError(tr("editorUnresponsive")); return false }
        guard buffer.needsResync else { return true }
        send(["type": "requestResync"])
        showError(tr("editorUnresponsive"))
        return false
    }

    private func reloadDocument() {
        let reply: [String: Any] = ["type": "reloadFinished", "hasFile": url != nil]
        guard !reloading else { return }
        guard let file = url, checkSync() else { send(reply); return }
        if isEdited {
            let alert = NSAlert()
            alert.messageText = tr("confirmReload")
            alert.addButton(withTitle: tr("cancel"))
            alert.addButton(withTitle: tr("reloadDocument"))
            guard alert.runModal() == .alertSecondButtonReturn else { send(reply); return }
        }
        if DocumentCache.eligible(file) {
            reloading = true
            changedDuringReload = false
            sourceQueue.async { [weak self] in
                let replacement = Result { try DocumentSource.read(file) }
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, self.ready else { return }
                    self.reloading = false
                    // A formerly small file can grow externally. Keep any
                    // in-flight editor changes that arrived while it loaded.
                    guard !self.changedDuringReload else { self.send(reply); return }
                    self.finishReload(replacement, reply: reply)
                }
            }
        } else {
            finishReload(Result { try DocumentSource.read(file, allowCache: false) }, reply: reply)
        }
    }
    private func finishReload(_ replacement: Result<DocumentSource, Error>, reply: [String: Any]) {
        var result = reply
        guard rejectedEdit == nil else { send(reply); return }
        do {
            setDocument(try replacement.get())
            contentChanged()
            updateTitle()
            if let source = source { result["source"] = source.metadata }
            else { result["text"] = buffer.text }
        } catch { showError(error.localizedDescription) }
        send(result)
    }

    func applyTheme(_ value: String) {
        let themeID = value == "dark" ? "solarized-dark" : (value == "light" ? "solarized-light" : value)
        let theme = nativeThemes[themeID] ?? nativeThemes["solarized-light"]!
        window.appearance = NSAppearance(named: theme.dark ? .darkAqua : .aqua)
        let rgb = theme.rgb
        let background = NSColor(srgbRed: rgb.0 / 255, green: rgb.1 / 255, blue: rgb.2 / 255, alpha: 1)
        window.backgroundColor = background
        if started { web.underPageBackgroundColor = background }
        loadingView.layer?.backgroundColor = background.cgColor
    }
    func show(inBackground: Bool = false) {
        background = inBackground
        group.select(self)
        showRequested = true
        if window.isMiniaturized { window.deminiaturize(nil) }
        // A New command from Help or About targets the existing document
        // window. Raise it now, while the command still owns the focus.
        if !background && !window.isKeyWindow && (hasFrame || (window.isVisible && NSApp.keyWindow != nil)) {
            bringForward()
        }
    }
    private func bringForward() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
    }
    private func presentFrame() {
        guard showRequested, group.selected === self else { return }
        group.displayReadyTab()
        // A late WebKit callback must not raise a window the user has left.
        if !window.isVisible && !window.isMiniaturized {
            if background || (group.owner?.lastGroup != nil && group.owner?.lastGroup !== group) {
                window.orderBack(nil)
            } else { bringForward() }
        }
    }
    private func reveal() {
        loadingView.isHidden = true
        presentFrame()
    }
    private func showPreparedContent() {
        guard showRequested else { reveal(); return }
        let snapshot = WKSnapshotConfiguration()
        snapshot.afterScreenUpdates = true
        web.takeSnapshot(with: snapshot) { [weak self] image, _ in
            guard let self = self, !self.loadingView.isHidden else { return }
            guard self.showRequested, let image = image,
                  let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                self.reveal()
                return
            }
            // Present the already-drawn toolbar on the first window frame while
            // WebKit commits its view to the newly visible window.
            self.loadingView.layer?.contents = cgImage
            self.loadingView.layer?.contentsGravity = .resize
            self.presentFrame()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                self?.loadingView.isHidden = true
                self?.loadingView.layer?.contents = nil
            }
        }
    }
    func updateTitle() { group.refresh() }
    func send(_ message: [String:Any], completion: ((Bool) -> Void)? = nil) {
        guard ready, let data = try? JSONSerialization.data(withJSONObject:message), let json = String(data:data,encoding:.utf8) else { completion?(false); return }
        // Entering the editor can itself still be queued in WebKit.
        if message["type"] as? String == "layout", message["layout"] as? String != "preview" { editorActive = true }
        web.evaluateJavaScript("window.receiveNative(\(json))") { _, error in
            if let error = error { NSLog("Web bridge: %@",error.localizedDescription) }
            completion?(error == nil)
        }
    }
    func loadIntoWeb() {
        let settings: [String: Any] = ["type":"preferences", "language":resolvedLanguage(), "horizontal":preferences.object(forKey:"horizontal") as? Double ?? 0.5,"vertical":preferences.object(forKey:"vertical") as? Double ?? 0.5,"theme":preferences.string(forKey:"theme") ?? "solarized-light"]
        send(settings) { [weak self] success in
            guard let self = self else { return }
            guard success else { self.reveal(); self.showError(tr("settingsFailed")); return }
            if self.restoreFailed {
                self.send(["type":"workspaceUnavailable"])
                return
            }
            var document: [String: Any] = ["type":"document","hasFile":self.url != nil,"base":self.server.origin + "doc/\(self.id)/"]
            document["layout"] = self.layout
            if let source = self.source { document["source"] = source.metadata }
            else { document["text"] = self.buffer.text }
            if let (key, detail) = self.notice { self.showNotice(key, detail:detail) }
            self.send(document) { [weak self] success in
                guard let self = self else { return }
                if !success { self.reveal(); self.showError(tr("documentFailed")) }
            }
            if let token = self.closingToken { self.send(["type":"pauseEditing","token":token]) }
        }
    }
    private func readSource(_ message: [String: Any]) {
        guard let sourceID = message["sourceId"] as? String,
              let request = DocumentCache.integer(message["request"]) else { return }
        let reply: [String: Any] = ["type":"sourceRange", "sourceId":sourceID, "request":request]
        let failure = reply.merging(["error":tr("documentFailed")]) { _, new in new }
        guard let cache = source, cache.id == sourceID,
              message["version"] == nil || DocumentCache.integer(message["version"]) == cache.version,
              let start = DocumentCache.integer(message["start"]),
              let length = DocumentCache.integer(message["length"]) else { send(failure); return }
        let view = cache.snapshot
        sourceQueue.async { [weak self, weak cache] in
            let value = try? view.read(start: start, length: length)
            DispatchQueue.main.async { [weak self, weak cache] in
                guard let self = self, self.ready else { return }
                guard let cache = cache, self.source === cache, let value = value else { self.send(failure); return }
                var packet = reply
                packet["text"] = value
                self.web.callAsyncJavaScript("window.receiveNative(message)", arguments:["message":packet], in:nil, in:.page) { [weak self] delivery in
                    if case .failure = delivery { self?.send(failure) }
                }
            }
        }
    }

    // Only an explicit copy/cut requests the selected text in one string.
    // Never clear the clipboard for a failed, superseded or stale request.
    private func copySource(_ message: [String: Any]) {
        guard let id = message["sourceId"] as? String, let request = DocumentCache.integer(message["request"]) else { return }
        let reply: [String: Any] = ["type":"sourceCopied", "sourceId":id, "request":request]
        let failure = reply.merging(["error":tr("documentFailed")]) { _, new in new }
        guard let cache = source, cache.id == id, rejectedEdit == nil, !reloading,
              let version = DocumentCache.integer(message["version"]), version == cache.version,
              let start = DocumentCache.integer(message["start"]),
              let count = DocumentCache.integer(message["length"]), count > 0 else { send(failure); return }
        let view = cache.snapshot
        let change = NSPasteboard.general.changeCount
        copyRequest = request
        sourceQueue.async { [weak self, weak cache] in
            let text = try? view.selection(start: start, length: count)
            DispatchQueue.main.async { [weak self, weak cache] in
                guard let self = self, self.ready else { return }
                let board = NSPasteboard.general
                guard self.copyRequest == request, let cache = cache, self.source === cache,
                      cache.version == version, self.rejectedEdit == nil, !self.reloading,
                      board.changeCount == change, let text = text else { self.send(failure); return }
                self.copyRequest = nil
                board.clearContents()
                self.send(board.writeObjects([text as NSString]) ? reply : failure)
            }
        }
    }

    // Initiated only from a native user action. No script message can
    // request the system clipboard. The one-use token belongs to this tab.
    fileprivate func beginPaste(_ bytes: Data) -> Bool {
        guard ready, editorActive, sourceFocused, !commandPending, !reloading,
              pendingPaste == nil, bytes.count > 65536 else { return false }
        let paste = ClipboardPaste(bytes)
        pendingPaste = paste
        send(["type":"pasteSource", "pasteId":paste.id, "length":paste.count]) { [weak self, weak paste] accepted in
            guard let self, let paste, self.pendingPaste === paste else { return }
            if !accepted { self.pendingPaste = nil }
        }
        return true
    }

    private func stageSource(_ message: [String: Any]) {
        guard let id = message["sourceId"] as? String, let request = DocumentCache.integer(message["request"]) else { return }
        var reply: [String: Any] = ["type":"sourceStaged", "sourceId":id, "request":request]
        do {
            guard let cache = source, !reloading, rejectedEdit == nil else { throw CocoaError(.fileReadCorruptFile) }
            if let pasteID = message["pasteId"] as? String {
                guard let paste = pendingPaste, paste.id == pasteID, message["text"] == nil,
                      let start = DocumentCache.integer(message["start"]) else { throw CocoaError(.fileReadCorruptFile) }
                let chunk = try paste.next(at:start)
                var block = message
                block["text"] = chunk
                try cache.stage(block)
                reply["text"] = chunk
                reply["end"] = paste.offset
                if paste.offset == paste.count { pendingPaste = nil }
            } else {
                try cache.stage(message)
            }
            // Save and quit use an inactivity deadline, not a total paste limit.
            checkpoint?.timer.fireDate = Date(timeIntervalSinceNow: 15)
        } catch { reply["error"] = error.localizedDescription }
        send(reply)
    }

    // Apply in bridge order. No subsequent save, reload or close can race
    // ahead of a paste, even when both commands came from the same JS task.
    private func editSource(_ message: [String: Any]) {
        guard let id = message["sourceId"] as? String, !id.isEmpty else { return }
        let requested = DocumentCache.integer(message["version"])
        var reply: [String: Any] = ["type":"sourceEdited", "sourceId":id, "version":requested ?? -1]
        let wasEdited = isEdited
        let promote = message["promote"] as? Bool == true
        let ownsRequest = source?.id == id || (source == nil && (rejectedEdit?.id == id || (rejectedEdit == nil && promote)))
        do {
            guard ownsRequest, !reloading, !buffer.needsResync else { throw CocoaError(.fileReadCorruptFile) }
            if let flag = message["promote"], CFGetTypeID(flag as CFTypeRef) != CFBooleanGetTypeID() {
                throw CocoaError(.fileReadCorruptFile)
            }
            if let cache = source {
                guard !promote else { throw CocoaError(.fileReadCorruptFile) }
                try cache.edit(message)
            } else {
                guard promote else { throw CocoaError(.fileReadCorruptFile) }
                let draft = try DocumentCache(promoting: buffer.text, savedText: buffer.isEdited ? buffer.savedText : nil,
                                              id:id, format:format, revision:revision)
                try draft.edit(message)
                source = draft
                buffer.reset(to: "")
            }
            if let failed = rejectedEdit, let version = requested, version >= failed.through { rejectedEdit = nil }
            contentChanged()
        } catch {
            let next = (source?.version ?? 0) + 1
            if ownsRequest && (requested ?? next) >= next {
                rejectedEdit = (id, max(rejectedEdit?.through ?? 0, requested ?? next))
            }
            reply["error"] = error.localizedDescription
        }
        if wasEdited != isEdited { updateTitle() }
        send(reply)
    }

    fileprivate func handlesEdit(_ command: String) -> Bool {
        if command == "paste" { return editorActive && sourceFocused && !reloading }
        guard source != nil, !reloading else { return false }
        return sourceFocused || (sourceHistory && (command == "undo" || command == "redo"))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let data = message.body as? [String:Any], let type = data["type"] as? String else { return }
        // A delayed mutation (e.g. a cut awaiting the clipboard) can arrive
        // while a different tab is still confirming its edits. Cancel closing.
        if commandPending, checkpoint == nil, type == "editSource" || type == "changed" || type == "stageSource" {
            changedAfterCheckpoint = true
        }
        switch type {
        case "ready": ready = true; loadIntoWeb(); if group.selected === self { group.refresh() }
        case "retryWorkspace":
            guard restoreFailed, !restoring, let tab = pendingRestore, let owner = group.owner else { return }
            restoring = true
            owner.restoreTab(self, from:tab)
        case "tabLayout":
            if let start = data["start"] as? CGFloat, start.isFinite,
               let step = data["step"] as? CGFloat, step.isFinite, step > 0,
               let count = data["count"] as? Int, count == group.tabs.count {
                tabLayout = (start,step,count)
            }
        case "tab":
            guard group.displayed === self, let id = data["id"] as? String,
                  let action = data["action"] as? String else { return }
            guard let doc = group.tabs.first(where: { $0.tabID == id }) else {
                // The captured tab may already have closed. Release the
                // borrowed strip so a pending renderer can become visible.
                if action == "cancel" || action == "end" { group.drag("cancel", doc:self, all:false) }
                return
            }
            switch action {
            case "select": doc.show()
            case "close": group.closeTab(doc)
            default: group.drag(action, doc:doc, all:data["all"] as? Bool == true, index:data["index"] as? Int)
            }
        case "displayReady": showPreparedContent()
        case "openDocument": (NSApp.delegate as? AppDelegate)?.openDocument(nil)
        case "reloadDocument": reloadDocument()
        case "saveDocument": if !commandPending { _ = save() }
        case "editorActive": editorActive = data["active"] as? Bool == true
        case "layout":
            if let value = data["layout"] as? String, WorkspaceTab.layouts.contains(value), value != layout {
                layout = value
                group.owner?.workspaceChanged()
            }
        case "content":
            guard let check = checkpoint, data["action"] as? String == check.token else { return }
            checkpoint = nil
            if data["failed"] as? Bool == true { check.reply(false); return }
            if let failed = rejectedEdit {
                // confirmClose still allows an explicit discard. checkSync
                // blocks saving until the rejected writes have been retried.
                check.reply(data["sourceId"] as? String == failed.id && DocumentCache.integer(data["version"]) == failed.through)
            } else if let cache = source {
                check.reply(data["sourceId"] as? String == cache.id && DocumentCache.integer(data["version"]) == cache.version)
            } else {
                // Earlier 'changed' messages already updated the buffer.
                check.reply(data["sourceId"] == nil && data["text"] is NSString)
            }
        case "readSource": readSource(data)
        case "copySource": copySource(data)
        case "endPaste":
            if let paste = pendingPaste, paste.id == data["pasteId"] as? String { pendingPaste = nil }
        case "stageSource": stageSource(data)
        case "abortSource": source?.abort(data)
        case "editSource": editSource(data)
        case "sourceFocus":
            guard (source?.id ?? "") == data["sourceId"] as? String else { return }
            sourceFocused = data["focused"] as? Bool == true
            sourceHistory = data["history"] as? Bool == true
            group.owner?.updateEditTargets()
        case "changed":
            guard source == nil else { return }
            if reloading { changedDuringReload = true }
            let wasEdited = isEdited, syncing = buffer.needsResync
            buffer.change(data)
            contentChanged()
            if !syncing && buffer.needsResync { send(["type":"requestResync"]) }
            if wasEdited != isEdited { updateTitle() }
        case "ratios":
            for key in ["horizontal","vertical"] { if let number = data[key] as? Double, (0.15...0.85).contains(number) { preferences.set(number,forKey:key) } }
        case "theme":
            if let theme = data["theme"] as? String, nativeThemes[theme] != nil {
                preferences.set(theme, forKey: "theme")
                let app = NSApp.delegate as? AppDelegate
                for document in app?.windows ?? [] {
                    document.applyTheme(theme)
                    document.send(["type": "theme", "theme": theme])
                }
                app?.markdownHelp?.applyTheme(theme)
            }
        case "openLink":
            if let href = data["href"] as? String, let link = URL(string:href,relativeTo:url?.deletingLastPathComponent())?.absoluteURL, ["http","https","mailto","file"].contains(link.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(link) }
        default: break
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = action.request.url else { decisionHandler(.cancel); return }
        if target.absoluteString.hasPrefix(server.origin) { decisionHandler(.allow) } else { decisionHandler(.cancel) }
    }
    func exportPDF(to file: URL, completion: ((Bool) -> Void)? = nil) {
        guard ready, let base = URL(string: server.origin) else { showError(tr("previewNotReady")); completion?(false); return }
        guard pdfExporter == nil else { completion?(false); return }
        if let url = url, let original = DocumentRevision(url), original == DocumentRevision(file) {
            showError(tr("pdfExportFailed")); completion?(false); return
        }
        let exporter = PDFExporter(editor: web, base: base, destination: file) { [weak self] result in
            self?.pdfExporter = nil
            switch result {
            case .success: completion?(true)
            case .failure(let error):
                if self?.ready == true { self?.showError("\(tr("pdfExportFailed")): \(error.localizedDescription)") }
                completion?(false)
            }
        }
        pdfExporter = exporter
        exporter.begin()
    }
    func choosePDFExport() {
        guard pendingRestore == nil else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (url?.deletingPathExtension().lastPathComponent ?? tr("untitled")) + ".pdf"
        panel.allowedContentTypes = [.pdf]
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let file = panel.url { exportPDF(to: file) }
    }

    // Native commands can overtake a paste still executing in the WebContent
    // process. Its content reply uses the same ordered channel as edits.
    // Query all live editors in parallel, including apparently clean ones.
    // A nil result means AppKit must wait for the deferred continuation.
    @discardableResult
    fileprivate static func afterEdits(_ documents: [DocumentWindow], closing: Bool = false,
                                       deferred: @escaping (Bool) -> Void = { _ in },
                                       persist: ((@escaping (Bool) -> Void) -> Void)? = nil,
                                       perform: @escaping () -> Bool) -> Bool? {
        guard !documents.contains(where: { $0.commandPending }) else { return false }
        let token = UUID().uuidString
        documents.forEach {
            $0.commandPending = true
            $0.changedAfterCheckpoint = false
            if closing { $0.closingToken = token }
        }
        // A visible toolbar can already be entering edit mode while its
        // first editorActive message is still queued in WebKit.
        let editors = documents.filter {
            $0.ready && $0.pendingRestore == nil && ($0.editorActive || (persist != nil && $0.group.displayed === $0 && $0.hasFrame))
        }
        // Keep the editor frozen through the durable write, including a
        // streamed draft that outlives the renderer's content reply.
        func release(_ ok: Bool) {
            documents.forEach { $0.commandPending = false; $0.closingToken = nil }
            deferred(ok)
            if closing {
                for doc in documents where doc.ready {
                    doc.send(["type":"resumeEditing", "token":token])
                }
            }
        }
        guard !editors.isEmpty else {
            let approved = perform()
            if approved, let persist { persist(release); return nil }
            documents.forEach { $0.commandPending = false; $0.closingToken = nil }
            return approved
        }
        var waiting = Set(editors.map(\.id))
        var timeout: Timer?
        func finish(failed: DocumentWindow?) {
            guard let timer = timeout else { return }
            timeout = nil
            timer.invalidate()
            editors.forEach { $0.checkpoint = nil }
            // Leave the script handler before opening any modal dialogs.
            // AppKit runs only its modal panel mode while quitting.
            RunLoop.main.perform(inModes: [.default, .modalPanel]) {
                if let failed = failed, failed.ready { failed.showError(tr("editorUnresponsive")) }
                let approved = failed == nil && editors.allSatisfy(\.ready) && perform()
                if approved, let persist { persist(release) }
                else { release(approved) }
            }
        }
        let timer = Timer(timeInterval: 15, repeats: false) { _ in
            finish(failed: editors.first { waiting.contains($0.id) })
        }
        timeout = timer
        RunLoop.main.add(timer, forMode: .common)
        RunLoop.main.add(timer, forMode: .modalPanel)
        for doc in editors {
            doc.checkpoint = (token, timer, { matched in
                guard matched else { finish(failed:doc); return }
                waiting.remove(doc.id)
                if waiting.isEmpty { finish(failed:nil) }
            })
            // Freeze only closing editors. Resume the same element on cancel
            // without interfering with a reload that already owns inert.
            doc.web.callAsyncJavaScript("""
                if (closing) window.receiveNative({type:'pauseEditing', token});
                window.receiveNative({type:'requestContent', action:token});
                """, arguments:["closing":closing, "token":token], in:nil, in:.page) { [weak doc] result in
                guard let doc = doc, let check = doc.checkpoint, check.token == token else { return }
                if case .failure = result { check.reply(false) }
            }
        }
        return nil
    }

    fileprivate var canPersist: Bool {
        !changedAfterCheckpoint && !reloading && rejectedEdit == nil && !buffer.needsResync
    }

    fileprivate static func confirmClosing(_ documents: [DocumentWindow]) -> Bool {
        guard !documents.contains(where: \.changedAfterCheckpoint) else { return false }
        for doc in documents where doc.isEdited {
            doc.show()
            if !doc.confirmClose() { return false }
        }
        return !documents.contains(where: \.changedAfterCheckpoint)
    }

    func requestSave(asNew: Bool = false) {
        whenLoaded { [weak self] in
            guard let self else { return }
            Self.afterEdits([self]) { self.save(asNew:asNew) }
        }
    }

    func save(asNew: Bool = false) -> Bool {
        guard pendingRestore == nil, !reloading, checkSync() else { return false }
        var destination = url
        if destination == nil || asNew {
            let panel = NSSavePanel(); panel.nameFieldStringValue = url?.lastPathComponent ?? (tr("untitled") + ".md"); panel.canCreateDirectories = true
            let chooser = asNew ? SaveFormatChooser(panel: panel) : nil
            if !asNew { panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText] }
            let response = panel.runModal()
            guard response == .OK, let selected = panel.url else { return false }; destination = selected
            if chooser?.popup.indexOfSelectedItem == 1 { exportPDF(to: selected); return false }
        }
        guard let file = destination else { return false }
        let current = DocumentRevision(file)
        if !asNew, file == url, current != revision {
            let alert = NSAlert(); alert.messageText = tr("changedExternally"); alert.informativeText = tr("confirmOverwrite"); alert.addButton(withTitle:tr("cancel")); alert.addButton(withTitle:tr("overwrite"))
            if alert.runModal() != .alertSecondButtonReturn { return false }
        }
        guard checkSync() else { return false }
        do {
            if let source = source {
                try source.save(to: file, replacing: current, using:format)
            } else {
                let snapshot = buffer.text
                let output = format.newline == "\n" ? snapshot : snapshot.replacingOccurrences(of:"\n",with:format.newline)
                guard var data = output.data(using:format.encoding) else { showError(tr("saveEncoding")); return false }
                if !format.byteOrderMark.isEmpty { data.insert(contentsOf: format.byteOrderMark, at: 0) }
                guard current == DocumentRevision(file) else { throw CocoaError(.fileWriteFileExists) }
                try data.write(to:file,options:.atomic)
                buffer.reset(to: snapshot)
            }
            let pathChanged = url != file
            url = file; revision = DocumentRevision(file)
            recovered = false
            clearRecoveryNotice()
            group.owner?.workspaceChanged()
            server.setFolder(file.deletingLastPathComponent(),for:id); updateTitle()
            if pathChanged { send(["type":"documentBase", "base":server.origin + "doc/\(id)/"]) }
            if let source = source { send(["type":"sourceSaved", "sourceId":source.id, "version":source.version]) }
            (NSApp.delegate as? AppDelegate)?.recordRecent(file)
            return true
        } catch { showError("\(tr("saveFailed")): \(error.localizedDescription)"); return false }
    }
    func confirmClose() -> Bool {
        guard isEdited else { return true }
        if restoreFailed {
            guard !restoring else { return false }
            let alert = NSAlert()
            alert.messageText = tr("workspaceDraftFailed")
            alert.informativeText = name
            alert.addButton(withTitle:tr("cancel"))
            alert.addButton(withTitle:tr("discard"))
            return alert.runModal() == .alertSecondButtonReturn && restoreFailed && !restoring
        }
        if rejectedEdit != nil {
            let alert = NSAlert()
            alert.messageText = tr("editorUnresponsive")
            alert.informativeText = tr("loseChanges")
            alert.addButton(withTitle: tr("cancel"))
            alert.addButton(withTitle: tr("discard"))
            return alert.runModal() == .alertSecondButtonReturn
        }
        guard checkSync() else { return false }
        let alert = NSAlert(); alert.messageText = tr("saveChanges"); alert.informativeText = tr("loseChanges"); alert.addButton(withTitle:tr("save")); alert.addButton(withTitle:tr("cancel")); alert.addButton(withTitle:tr("discard"))
        switch alert.runModal() { case .alertFirstButtonReturn: return save(); case .alertThirdButtonReturn: return true; default: return false }
    }
    func dispose() {
        showRequested = false
        ready = false
        pdfExporter?.cancel()
        source = nil
        rejectedEdit = nil
        copyRequest = nil
        pendingPaste = nil
        onLoad.removeAll()
        if started {
            web.navigationDelegate = nil
            web.stopLoading()
            server.setFolder(nil,for:id)
            web.configuration.userContentController.removeScriptMessageHandler(forName:"app")
        }
        closed?()
    }
    func showError(_ message: String) { let alert = NSAlert(); alert.messageText = message; alert.runModal() }
}

final class MarkdownHelpWindow: NSObject, WKNavigationDelegate {
    let window: NSWindow
    let web: WKWebView
    private var selectedTheme: String

    init(url: URL, theme: String) {
        selectedTheme = theme
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addUserScript(WKUserScript(source: "window.__markdownREInitialLanguage=\'\(resolvedLanguage())\';", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web = WKWebView(frame: .zero, configuration: configuration)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 820, height: 700),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        super.init()
        window.title = tr("syntax")
        window.minSize = NSSize(width: 480, height: 400)
        window.center()
        window.contentView = web
        web.navigationDelegate = self
        applyTheme(theme)
        if url.isFileURL { web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent()) } else { web.load(URLRequest(url: url)) }
    }
    func applyTheme(_ themeID: String) {
        selectedTheme = themeID
        let normalized = themeID == "dark" ? "solarized-dark" : (themeID == "light" ? "solarized-light" : themeID)
        let theme = nativeThemes[normalized] ?? nativeThemes["solarized-light"]!
        window.appearance = NSAppearance(named: theme.dark ? .darkAqua : .aqua)
        let rgb = theme.rgb
        let background = NSColor(srgbRed: rgb.0 / 255, green: rgb.1 / 255, blue: rgb.2 / 255, alpha: 1)
        window.backgroundColor = background
        web.underPageBackgroundColor = background
        let foreground = normalized == "solarized-dark" ? "#839496" : normalized == "solarized-light" ? "#657b83" : theme.dark ? "#e0e0e0" : "#252a30"
        let script = "document.documentElement.dataset.theme='\(theme.dark ? "dark" : "light")'; document.documentElement.style.setProperty('--background','rgb(\(Int(rgb.0)), \(Int(rgb.1)), \(Int(rgb.2)))'); document.documentElement.style.setProperty('--text','\(foreground)');"
        web.evaluateJavaScript(script, completionHandler: nil)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { applyTheme(selectedTheme) }
    func applyLanguage() {
        window.title = tr("syntax")
        web.evaluateJavaScript("window.__markdownREInitialLanguage='\(resolvedLanguage())'; window.setHelpLanguage?.(window.__markdownREInitialLanguage)", completionHandler: nil)
    }
    func show() { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
}

// A compact native panel keeps the app and developer marks visually distinct.
final class AboutWindow {
    let window: NSPanel
    let versionLabel: NSTextField
    let detailLabel: NSTextField
    let developerLogo: NSImageView

    init() {
        window = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 380, height: 410), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = tr("about")
        window.center()
        let appIcon = NSImageView()
        let appIconPaths = [Bundle.main.resourceURL?.appendingPathComponent("MarkdownRE.icns"), URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("web-dist/MarkdownRE.png")].compactMap { $0 }
        appIcon.image = appIconPaths.lazy.compactMap { NSImage(contentsOf: $0) }.first ?? NSApplication.shared.applicationIconImage
        appIcon.imageScaling = .scaleProportionallyUpOrDown
        let title = NSTextField(labelWithString: "MarkdownRE")
        title.font = NSFont.systemFont(ofSize: 21, weight: .semibold)
        let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
        versionLabel = NSTextField(labelWithString: "Version \(appVersion)")
        versionLabel.identifier = NSUserInterfaceItemIdentifier("about-version")
        versionLabel.textColor = .secondaryLabelColor
        detailLabel = NSTextField(wrappingLabelWithString: tr("aboutDetail"))
        detailLabel.alignment = .center
        detailLabel.font = NSFont.systemFont(ofSize: 12)
        detailLabel.textColor = .secondaryLabelColor
        developerLogo = NSImageView()
        developerLogo.identifier = NSUserInterfaceItemIdentifier("about-developer-logo")
        developerLogo.imageScaling = .scaleProportionallyUpOrDown
        let paths = [Bundle.main.resourceURL?.appendingPathComponent("web/RayStudioLabs-mark.svg"), URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("web-dist/RayStudioLabs-mark.svg")].compactMap { $0 }
        developerLogo.image = paths.lazy.compactMap { NSImage(contentsOf: $0) }.first
        let copyright = NSTextField(labelWithString: "© 2026 RayStudioLabs")
        copyright.font = NSFont.systemFont(ofSize: 11)
        copyright.textColor = .secondaryLabelColor
        let stack = NSStackView(views: [appIcon, title, versionLabel, detailLabel, developerLogo, copyright])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 8
        stack.setCustomSpacing(14, after: appIcon)
        stack.setCustomSpacing(20, after: versionLabel)
        stack.setCustomSpacing(24, after: detailLabel)
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView?.addSubview(stack)
        appIcon.translatesAutoresizingMaskIntoConstraints = false
        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        developerLogo.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: window.contentView!.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: window.contentView!.centerYAnchor),
            appIcon.widthAnchor.constraint(equalToConstant: 80), appIcon.heightAnchor.constraint(equalToConstant: 80),
            detailLabel.widthAnchor.constraint(equalToConstant: 320),
            developerLogo.widthAnchor.constraint(equalToConstant: 32), developerLogo.heightAnchor.constraint(equalToConstant: 32)
        ])
    }
    func show() { updateLanguage(); window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    func updateLanguage() { window.title = tr("about"); detailLabel.stringValue = tr("aboutDetail") }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    // AppKit can add these system commands after the menu is created. Filter
    // them when the Edit menu opens, including when the system rebuilds it.
    private func removeUnwantedEditItems(_ menu: NSMenu) {
        let autoFillTitles: Set<String> = ["autofill", "auto fill", "自动填充", "自動填充", "自動填入"]
        for item in menu.items {
            let action = item.action.map(NSStringFromSelector) ?? ""
            let title = item.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if action == "startDictation:" || action == "orderFrontCharacterPalette:" || (item.submenu != nil && autoFillTitles.contains(title)) {
                menu.removeItem(item)
            }
        }
    }
    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === documentMenu { populateDocumentMenu(menu) }
        else { updateEditTargets(); removeUnwantedEditItems(menu) }
    }
    func menuWillOpen(_ menu: NSMenu) { if menu !== documentMenu { removeUnwantedEditItems(menu) } }

    var server: ResourceServer!
    var windows: [DocumentWindow] = []
    private let openQueue = DispatchQueue(label: "MarkdownRE.open", qos: .userInitiated)
    private var pendingFiles: [URL] = []
    private var launchFiles: [URL] = []
    private var afterOpen: (() -> Void)?
    private var workspace: WorkspaceStore?
    private let writer = DispatchQueue(label:"MarkdownRE.workspace", qos:.utility)
    private var workspaceTimer: Timer?
    private var firstChange = Date()
    private var restoringWorkspace = false
    private var savingWorkspace = false
    private var saveAgain = false
    private var savingToClose = false
    private var suspended = false
    private var reportedSaveError = false
    private var documentMenu = NSMenu()
    private var editItems: [NSMenuItem] = []

    // In a paged editor the WebView's selection and local undo stack cover
    // only the mounted window. Keep the normal responder chain everywhere
    // else, including the Find/Replace inputs. Paste always stays native.
    fileprivate func updateEditTargets(reset: Bool = false) {
        let doc = reset ? nil : active
        for item in editItems {
            guard let command = item.representedObject as? String else { continue }
            let paged = doc?.handlesEdit(command) == true
            let action = paged ? #selector(runSourceEdit(_:)) : Selector(command + ":")
            if item.action != action {
                item.action = action
                item.target = paged ? self : nil
            }
            if command == "redo", item.isHidden == paged { item.isHidden = !paged }
        }
    }
    @objc private func runSourceEdit(_ item: NSMenuItem) {
        guard let command = item.representedObject as? String, let doc = active, doc.handlesEdit(command) else { return }
        if command == "paste" {
            let board = NSPasteboard.general
            if board.pasteboardItems?.count == 1, let bytes = board.data(forType:.string),
               doc.beginPaste(bytes) { return }
            // Preserve native handling for small, non-text and multi-item selections.
            NSApp.sendAction(#selector(NSText.paste(_:)), to:nil, from:item)
            return
        }
        doc.send(["type":"edit", "command":command])
    }
    var recentMenu = NSMenu(title:tr("recent"))
    var markdownHelp: MarkdownHelpWindow?
    var aboutWindow: AboutWindow?
    var recents: [String] { preferences.stringArray(forKey:"recent") ?? [] }
    func applicationWillFinishLaunching(_ notification: Notification) {
        if preferences.string(forKey: "theme") == "pastel-dark" {
            preferences.set("dark-background", forKey: "theme")
        }
        do {
            guard let root = Bundle.main.resourceURL?.appendingPathComponent("web") else { throw NSError(domain:"MarkdownRE",code:1) }
            server = try ResourceServer(resources:root)
        } catch { let a=NSAlert(); a.messageText="\(tr("startupFailed")): \(error.localizedDescription)";a.runModal();NSApp.terminate(nil) }
        setupMenus()
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        startWorkspace(in:WorkspaceStore.folder, opening:launchFiles, openBlankIfEmpty:false)
        launchFiles.removeAll()
        DispatchQueue.main.asyncAfter(deadline:.now()+0.3) {
            if self.windows.isEmpty && self.pendingFiles.isEmpty && !self.suspended { self.newDocument(nil) }
        }
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        if workspace == nil { launchFiles.append(contentsOf:urls) }
        else { for url in urls { open(url) } }
    }
    func application(_ sender: NSApplication, openFile filename: String) -> Bool {
        application(sender, open:[URL(fileURLWithPath:filename)])
        return true
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if workspace != nil && !hasVisibleWindows && !savingToClose && pendingFiles.isEmpty {
            if let doc = lastGroup?.selected ?? windows.last { doc.show() }
            else if let store = workspace, suspended { startWorkspace(in:store.file.deletingLastPathComponent()) }
            else { open(nil) }
        }
        return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        var result: Bool?
        var waiting = false
        prepareToQuit { ok in
            var approved = ok
            if ok && self.reportedSaveError && self.windows.isEmpty {
                let alert = NSAlert()
                alert.messageText = tr("workspaceClearFailed")
                alert.addButton(withTitle:tr("cancel"))
                alert.addButton(withTitle:tr("quit"))
                approved = alert.runModal() == .alertSecondButtonReturn
                if !approved { self.suspended = false }
            }
            if waiting { sender.reply(toApplicationShouldTerminate:approved) }
            else { result = approved }
        }
        waiting = true
        guard let result else { return .terminateLater }
        return result ? .terminateNow : .terminateCancel
    }
    weak var lastGroup: DocumentGroup?
    var active: DocumentWindow? { (NSApp.keyWindow?.delegate as? DocumentGroup)?.selected }
    func open(_ url: URL?) {
        if suspended && windows.isEmpty, let store = workspace {
            startWorkspace(in:store.file.deletingLastPathComponent(), openBlankIfEmpty:false)
        }
        // Once a large open is queued, follow it with every later file
        // request, including requests to focus an existing draft.
        if let url, !pendingFiles.isEmpty || DocumentCache.eligible(url) {
            pendingFiles.append(url)
            if pendingFiles.count == 1 { openNextFile() }
        } else if let url, let existing = existingDocument(url) {
            existing.show()
        } else {
            finishOpen(url, prepared:nil)
        }
    }

    private func openNextFile() {
        while let url = pendingFiles.first {
            if let existing = existingDocument(url) {
                existing.show()
                pendingFiles.removeFirst()
                continue
            }
            openQueue.async { [weak self] in
                let prepared = Result { try DocumentSource.read(url) }
                RunLoop.main.perform(inModes:[.default, .modalPanel]) { [weak self] in
                    guard let self else { return }
                    if let existing = self.existingDocument(url) {
                        existing.show()
                    } else {
                        self.finishOpen(url, prepared:prepared)
                    }
                    self.pendingFiles.removeFirst()
                    self.openNextFile()
                }
            }
            return
        }
        let done = afterOpen
        afterOpen = nil
        done?()
    }
    private func finishOpen(_ url: URL?, prepared: Result<DocumentSource, Error>?) {
        do {
            let target = [NSApp.keyWindow?.delegate as? DocumentGroup,
                          NSApp.mainWindow?.delegate as? DocumentGroup, lastGroup]
                .compactMap { $0 }.first { $0.owner === self && !$0.tabs.isEmpty }
                ?? windows.last(where: { !$0.group.tabs.isEmpty })?.group
            let doc = try DocumentWindow(server:server,url:url,group:target ?? DocumentGroup(),prepared:prepared?.get())
            track(doc)
            doc.show(); if let url = url { recordRecent(url) }
        } catch { let a=NSAlert(); a.messageText=tr("openFailed"); a.informativeText=error.localizedDescription;a.runModal() }
    }
    func track(_ doc: DocumentWindow) {
        windows.append(doc)
        doc.group.owner = self
        lastGroup = doc.group
        workspaceChanged()
        doc.closed = { [weak self, weak doc] in
            guard let doc = doc else { return }
            self?.windows.removeAll { $0 === doc }
            self?.workspaceChanged()
            // Keep the document and window alive until AppKit finishes its callback.
            DispatchQueue.main.async { withExtendedLifetime(doc) {} }
        }
    }
    func recordRecent(_ url: URL) { var items=recents.filter {$0 != url.path}; items.insert(url.path,at:0); preferences.set(Array(items.prefix(50)),forKey:"recent"); updateRecent() }
    @objc func newDocument(_ sender: Any?) { open(nil) }
    @objc func openDocument(_ sender: Any?) { let p=NSOpenPanel();p.allowedContentTypes=[.plainText];p.allowsMultipleSelection=true;if p.runModal() == .OK { p.urls.forEach { open($0) } } }
    @objc func openRecent(_ sender: NSMenuItem) { guard let path=sender.representedObject as? String else{return}; if FileManager.default.fileExists(atPath:path) { open(URL(fileURLWithPath:path)) } else { let a=NSAlert();a.messageText=tr("missingFile");a.informativeText=path;a.addButton(withTitle:tr("removeRecent"));a.addButton(withTitle:tr("cancel"));if a.runModal() == .alertFirstButtonReturn {preferences.set(recents.filter{$0 != path},forKey:"recent");updateRecent()} } }
    @objc func save(_ sender: Any?) { active?.requestSave() }
    @objc func saveAs(_ sender: Any?) { active?.requestSave(asNew:true) }
    @objc func exportPDF(_ sender: Any?) { active?.choosePDFExport() }
    @objc func setDefaultMarkdownApplication(_ sender: Any?) {
        guard let markdown = UTType(filenameExtension: "md") else {
            let alert = NSAlert()
            alert.messageText = tr("fileTypeFailed")
            alert.informativeText = tr("setDefaultHint")
            alert.runModal()
            return
        }
        NSWorkspace.shared.setDefaultApplication(at: Bundle.main.bundleURL, toOpen: markdown) { error in
            DispatchQueue.main.async {
                let alert = NSAlert()
                if let error = error {
                    alert.messageText = tr("setDefaultFailed")
                    alert.informativeText = error.localizedDescription
                } else {
                    alert.messageText = tr("setDefaultSuccess")
                    alert.informativeText = tr("setDefaultDetail")
                }
                alert.runModal()
            }
        }
    }
    @objc func showAbout(_ sender: Any?) {
        if aboutWindow == nil { aboutWindow = AboutWindow() }
        aboutWindow?.show()
    }
    @objc func showMarkdownHelp(_ sender: Any?) {
        if let help = markdownHelp { help.show(); return }
        guard let page = URL(string: server.origin + "help.html") else {
            let alert = NSAlert(); alert.messageText = tr("helpFailed"); alert.runModal(); return
        }
        let help = MarkdownHelpWindow(url: page, theme: preferences.string(forKey: "theme") ?? "solarized-light")
        markdownHelp = help
        help.show()
    }
    private func populateDocumentMenu(_ menu: NSMenu) {
        menu.removeAllItems()
        guard !windows.isEmpty else {
            menu.addItem(withTitle: tr("noOpenDocuments"), action: nil, keyEquivalent: "").isEnabled = false
            return
        }
        let closeMenu = NSMenu(title: tr("closeDocument"))
        let byTitle = Dictionary(grouping: windows, by: { $0.name })
        for (index, doc) in windows.enumerated() {
            var title = doc.name
            if byTitle[title, default: []].count > 1 {
                title = doc.url.map { ($0.path as NSString).abbreviatingWithTildeInPath } ?? "\(title) (\(index + 1))"
            }
            let select = menu.addItem(withTitle: title, action: #selector(chooseDocumentWindow(_:)), keyEquivalent: "")
            select.target = self
            select.representedObject = doc.id
            select.state = doc === active ? .on : .off
            let close = closeMenu.addItem(withTitle: title, action: #selector(closeDocumentWindow(_:)), keyEquivalent: "")
            close.target = self
            close.representedObject = doc.id
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: closeMenu.title, action: nil, keyEquivalent: "").submenu = closeMenu
    }
    private func selectedDocument(_ item: NSMenuItem) -> DocumentWindow? {
        guard let id = item.representedObject as? String else { return nil }
        return windows.first { $0.id == id }
    }
    @objc func chooseDocumentWindow(_ item: NSMenuItem) {
        selectedDocument(item)?.show()
    }
    @objc func closeDocumentWindow(_ item: NSMenuItem) {
        guard let doc = selectedDocument(item) else { return }
        doc.group.closeTab(doc)
    }
    @objc func closeActive(_ sender: Any?) {
        if let doc = active { doc.group.closeTab(doc) }
        else { NSApp.keyWindow?.performClose(sender) }
    }
    @objc func findInDocument(_ sender: Any?) { active?.send(["type":"find"]) }
    @objc func layout(_ sender: NSMenuItem) { if let value = sender.representedObject as? String { active?.send(["type":"layout","layout":value]) } }
    func updateRecent() { recentMenu.removeAllItems();for path in recents { let item=NSMenuItem(title:URL(fileURLWithPath:path).lastPathComponent,action:#selector(openRecent(_:)),keyEquivalent:"");item.target=self;item.representedObject=path;item.toolTip=path;recentMenu.addItem(item) } }
    @objc func chooseLanguage(_ sender: NSMenuItem) {
        guard let language = sender.representedObject as? String,
              language == "system" || languageNames.contains(where: { $0.0 == language }) else { return }
        preferences.set(language, forKey: "language")
        setupMenus()
        for document in windows { document.updateTitle(); document.send(["type":"language", "language":resolvedLanguage()]) }
        markdownHelp?.applyLanguage()
        aboutWindow?.updateLanguage()
    }
    func setupMenus() {
        let bar=NSMenu(); NSApp.mainMenu=bar
        let app=NSMenuItem();bar.addItem(app);let appMenu=NSMenu();app.submenu=appMenu
        let about = NSMenuItem(title:tr("about"),action:#selector(showAbout(_:)),keyEquivalent:"")
        about.target = self; appMenu.addItem(about); appMenu.addItem(.separator())
        let defaultApp = NSMenuItem(title:tr("defaultApp"),action:#selector(setDefaultMarkdownApplication(_:)),keyEquivalent:"")
        defaultApp.target = self; appMenu.addItem(defaultApp); appMenu.addItem(.separator())
        appMenu.addItem(withTitle:tr("quitApp"),action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        let file=NSMenuItem();bar.addItem(file);let fm=NSMenu(title:tr("file"));file.submenu=fm
        func add(_ menu:NSMenu,_ title:String,_ action:Selector,_ key:String,_ modifiers:NSEvent.ModifierFlags = [.command]) { let item=NSMenuItem(title:title,action:action,keyEquivalent:key);item.target=self;item.keyEquivalentModifierMask=modifiers;menu.addItem(item) }
        add(fm,tr("new"),#selector(newDocument(_:)),"n");add(fm,tr("open"),#selector(openDocument(_:)),"o")
        recentMenu = NSMenu(title:tr("recent"));let recent=NSMenuItem(title:tr("recent"),action:nil,keyEquivalent:"");recent.submenu=recentMenu;fm.addItem(recent);updateRecent()
        fm.addItem(.separator());add(fm,tr("save"),#selector(save(_:)),"s");add(fm,tr("saveAs"),#selector(saveAs(_:)),"s",[.command,.shift]);add(fm,tr("exportPdf"),#selector(exportPDF(_:)),"");fm.addItem(.separator());add(fm,tr("close"),#selector(closeActive(_:)),"w")
        let edit=NSMenuItem();bar.addItem(edit);let em=NSMenu(title:tr("edit"));em.delegate=self;edit.submenu=em
        editItems.removeAll()
        for (command, key) in [("undo","z"), ("redo","z"), ("cut","x"), ("copy","c"), ("paste","v"), ("selectAll","a")] {
            let item = em.addItem(withTitle:tr(command), action:Selector(command + ":"), keyEquivalent:key)
            if command == "redo" { item.keyEquivalentModifierMask = [.command,.shift] }
            item.representedObject = command
            editItems.append(item)
        }
        updateEditTargets()
        em.addItem(.separator());add(em,tr("find"),#selector(findInDocument(_:)),"f")
        let view=NSMenuItem();bar.addItem(view);let vm=NSMenu(title:tr("view"));view.submenu=vm
        for (title,value,key) in [(tr("preview"),"preview","1"),(tr("editor"),"editor","2"),(tr("horizontal"),"horizontal","3"),(tr("vertical"),"vertical","4")] { let item=NSMenuItem(title:title,action:#selector(layout(_:)),keyEquivalent:key);item.target=self;item.representedObject=value;vm.addItem(item) }
        vm.addItem(.separator())
        let languageItem = NSMenuItem(title:tr("language"),action:nil,keyEquivalent:"");let languageMenu = NSMenu(title:tr("language"));languageItem.submenu=languageMenu;vm.addItem(languageItem)
        let selected = preferences.string(forKey:"language") ?? "system"
        for (id,name) in [("system",tr("systemLanguage"))] + languageNames {
            let item=NSMenuItem(title:name,action:#selector(chooseLanguage(_:)),keyEquivalent:"");item.target=self;item.representedObject=id;item.state = id == selected ? .on : .off;languageMenu.addItem(item)
        }
        let windowItem = NSMenuItem()
        bar.addItem(windowItem)
        documentMenu = NSMenu(title: tr("windowMenu"))
        documentMenu.delegate = self
        windowItem.submenu = documentMenu
        populateDocumentMenu(documentMenu)
        let help=NSMenuItem();bar.addItem(help);let hm=NSMenu(title:tr("help"));help.submenu=hm
        add(hm,tr("syntax"),#selector(showMarkdownHelp(_:)),"")
    }
}
// The controller owns the live windows. Only immutable pieces and value
// snapshots cross to the workspace queue. A renderer is never required to
// write back an unopened tab.
extension AppDelegate {
    private func existingDocument(_ url: URL) -> DocumentWindow? {
        let key = url.standardizedFileURL
        if let doc = windows.first(where: { $0.url?.standardizedFileURL == key }) { return doc }
        let resolved = key.resolvingSymlinksInPath()
        return windows.first { $0.url?.standardizedFileURL.resolvingSymlinksInPath() == resolved }
    }

    private func fit(_ frame: NSRect, to window: NSWindow) {
        guard frame.width.isFinite, frame.height.isFinite, frame.origin.x.isFinite, frame.origin.y.isFinite,
              frame.width > 0, frame.height > 0,
              let screen = NSScreen.screens.first(where: { $0.frame.contains(NSPoint(x:frame.midX, y:frame.midY)) })
                ?? NSScreen.main else { return }
        let area = screen.visibleFrame
        let width = min(area.width, max(window.minSize.width, frame.width))
        let height = min(area.height, max(window.minSize.height, frame.height))
        window.setFrame(NSRect(x:max(area.minX, min(frame.minX, area.maxX-width)),
                               y:max(area.minY, min(frame.minY, area.maxY-height)),
                               width:width, height:height), display:false)
    }

    func startWorkspace(in folder: URL, opening urls: [URL] = [], openBlankIfEmpty: Bool = true) {
        guard windows.isEmpty else { return }
        restoringWorkspace = true
        suspended = false
        let store = WorkspaceStore(in:folder)
        workspace = store
        var unreadable = false
        var chosen: [DocumentWindow] = []
        var front: DocumentWindow?
        do {
            let state = try store.load()
            for (index, saved) in state.windows.enumerated() where !saved.tabs.isEmpty {
                let group = DocumentGroup()
                fit(saved.frame, to:group.window)
                for tab in saved.tabs {
                    let doc = try DocumentWindow(server:server, url:tab.url, group:group, restoring:tab)
                    track(doc)
                }
                let selected = group.tabs.indices.contains(saved.selected) ? group.tabs[saved.selected] : group.tabs[0]
                chosen.append(selected)
                if state.active == index { front = selected }
            }
        } catch { unreadable = true }
        // Restore only one real editor per window, with the foreground file
        // first in the read queue. A late background load cannot steal focus.
        if let current = front ?? chosen.last {
            current.show()
            for doc in chosen where doc !== current { doc.show(inBackground:true) }
            lastGroup = current.group
        }
        for url in urls { open(url) }
        if windows.isEmpty && pendingFiles.isEmpty && (openBlankIfEmpty || unreadable) { open(nil) }
        if unreadable { (lastGroup?.selected ?? windows.last)?.showNotice("workspaceRestoreFailed") }
        restoringWorkspace = false
        if !windows.isEmpty { workspaceChanged() }
    }

    fileprivate func restoreTab(_ doc: DocumentWindow, from tab: WorkspaceTab) {
        guard let store = workspace else { return }
        openQueue.async { [weak self, weak doc] in
            let result = Result { try store.restore(tab) }
            RunLoop.main.perform(inModes:[.default, .modalPanel]) { [weak self, weak doc] in
                guard let self, let doc, self.windows.contains(doc), doc.pendingRestore?.token == tab.token else { return }
                do {
                    let restored = try result.get()
                    if restored.notice == "workspaceDraftFailed" {
                        self.writer.async { store.preserve(tab.token) }
                    }
                    try doc.finishRestore(restored, from:tab)
                } catch {
                    if tab.body != nil {
                        doc.showUnavailable()
                        return
                    }
                    let group = doc.group
                    group.removeUnavailable(doc)
                    if self.windows.isEmpty && self.pendingFiles.isEmpty { self.open(nil) }
                    let current = group.selected ?? self.lastGroup?.selected ?? self.windows.last
                    current?.showNotice(tab.modified ? "workspaceDraftFailed" : "workspaceSkipped", detail:doc.name)
                }
            }
        }
    }

    private func captureWorkspace() throws -> WorkspaceState {
        var seen = Set<ObjectIdentifier>()
        var state = WorkspaceState()
        for doc in windows {
            let group = doc.group
            guard seen.insert(ObjectIdentifier(group)).inserted, let selected = group.selected,
                  let index = group.tabs.firstIndex(of:selected) else { continue }
            if group === lastGroup { state.active = state.windows.count }
            state.windows.append(WorkspaceWindow(frame:group.window.frame, selected:index,
                                                tabs:try group.tabs.map { try $0.workspaceTab() }))
        }
        return state
    }

    fileprivate func workspaceChanged(editing: Bool = false) {
        guard workspace != nil, !restoringWorkspace, !suspended, !savingToClose else { return }
        if savingWorkspace { saveAgain = true; return }
        if workspaceTimer == nil { firstChange = Date() }
        // Coalesce keystrokes but keep taking checkpoints during long edits.
        let interval = min(editing ? 1.0 : 0.35, max(0, 5 + firstChange.timeIntervalSinceNow))
        workspaceTimer?.invalidate()
        let timer = Timer(timeInterval:interval, repeats:false) { [weak self] _ in
            guard let self else { return }
            self.workspaceTimer = nil
            self.savingWorkspace = true
            self.writeWorkspace { ok in
                self.savingWorkspace = false
                if self.saveAgain {
                    self.saveAgain = false
                    self.workspaceChanged()
                }
            }
        }
        workspaceTimer = timer
        RunLoop.main.add(timer, forMode:.common)
    }

    private func writeWorkspace(_ completion: @escaping (Bool) -> Void) {
        guard let store = workspace else { completion(false); return }
        let capture = Result { try captureWorkspace() }
        writer.async {
            let result = Result { try store.save(capture.get()) }
            // AppKit can be running its modal loop while Quit is pending.
            RunLoop.main.perform(inModes:[.default, .modalPanel]) {
                switch result {
                case .success:
                    if self.reportedSaveError { self.windows.forEach { $0.clearNotice("workspaceSaveFailed") } }
                    self.reportedSaveError = false
                    completion(true)
                case .failure(let error):
                    if !self.reportedSaveError || self.savingToClose {
                        self.reportedSaveError = true
                        let selected = self.lastGroup?.selected ?? self.windows.last
                        let detail: String
                        if let draft = error as? UnavailableWorkspaceDraft {
                            detail = "\(tr("workspaceDraftFailed")) \(draft.name ?? tr("untitled")) (\(draft.position))"
                        } else { detail = error.localizedDescription }
                        selected?.showNotice("workspaceSaveFailed", detail:detail)
                    }
                    completion(false)
                }
            }
        }
    }

    fileprivate func preservesLastWindow(_ group: DocumentGroup) -> Bool {
        workspace != nil && !windows.isEmpty && windows.allSatisfy { $0.group === group }
    }

    fileprivate func closeLastWindow(_ group: DocumentGroup) {
        prepareToQuit { ok in
            if ok { group.window.close() }
        }
    }

    // A last-window close is a suspended session. A later Quit with no
    // remaining NSWindows must not overwrite it with an empty manifest.
    func prepareToQuit(_ completion: @escaping (Bool) -> Void) {
        if suspended && windows.isEmpty { completion(true); return }
        guard !savingToClose, afterOpen == nil else { completion(false); return }
        if !pendingFiles.isEmpty {
            afterOpen = { [weak self] in self?.prepareToQuit(completion) }
            return
        }
        let closing = windows
        guard workspace != nil else {
            let answer = DocumentWindow.afterEdits(closing, closing:true, deferred:completion) {
                self.windows == closing && DocumentWindow.confirmClosing(closing) && self.windows == closing
            }
            if let answer { completion(answer) }
            return
        }
        savingToClose = true
        workspaceTimer?.invalidate()
        workspaceTimer = nil
        func finish(_ success: Bool) {
            // Even a permanently unwritable profile must allow Quit once
            // the user has explicitly saved or discarded every tab.
            let approved = (success || closing.isEmpty) && self.windows == closing && self.pendingFiles.isEmpty &&
                closing.allSatisfy(\.canPersist)
            self.savingToClose = false
            self.suspended = approved
            if !approved {
                self.workspaceChanged()
            }
            completion(approved)
        }
        let answer = DocumentWindow.afterEdits(closing, closing:true, deferred:finish, persist:writeWorkspace) {
            self.windows == closing && self.pendingFiles.isEmpty && closing.allSatisfy(\.canPersist)
        }
        if let answer { finish(answer) }
    }
}


let app=NSApplication.shared
let delegate=AppDelegate()
app.delegate=delegate
app.setActivationPolicy(.regular)
app.run()
