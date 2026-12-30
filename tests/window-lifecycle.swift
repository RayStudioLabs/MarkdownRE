import PDFKit
import Vision
// AppKit lifecycle regression: use the real document window and owner, without
// showing a window or touching any user documents.
let testApp = NSApplication.shared
testApp.setActivationPolicy(.prohibited)
let testDelegate = AppDelegate()
testDelegate.server = try ResourceServer(resources: URL(fileURLWithPath: CommandLine.arguments[1]))
// The loading cover must remain until the WebView reports rendered content.
testDelegate.setupMenus()
let appMenu = testApp.mainMenu?.items.first?.submenu
let aboutItem = appMenu?.items.first
precondition(aboutItem?.title == tr("about") && aboutItem?.action == #selector(AppDelegate.showAbout(_:)) && aboutItem?.target === testDelegate, "About menu is missing")
precondition(appMenu?.items.contains(where: { $0.title == tr("defaultApp") && $0.action == #selector(AppDelegate.setDefaultMarkdownApplication(_:)) && $0.target === testDelegate }) == true, "Default Markdown application menu is missing")
testDelegate.showAbout(nil)
precondition(testApp.windows.contains(where: { $0 is NSPanel }), "About panel did not open")
precondition(testDelegate.aboutWindow?.developerLogo.image != nil, "Developer logo is missing from About panel")
let aboutVersion = testDelegate.aboutWindow?.versionLabel.stringValue ?? ""
precondition(aboutVersion.hasPrefix("Version ") && !aboutVersion.contains("("), "About panel must not show the build number")
if let destination = ProcessInfo.processInfo.environment["MARKDOWNRE_ABOUT_SCREENSHOT"], let content = testDelegate.aboutWindow?.window.contentView {
    content.layoutSubtreeIfNeeded()
    if let bitmap = content.bitmapImageRepForCachingDisplay(in: content.bounds) {
        content.cacheDisplay(in: content.bounds, to: bitmap)
        if let data = bitmap.representation(using: .png, properties: [:]) { try data.write(to: URL(fileURLWithPath: destination)) }
    }
}
testApp.windows.filter { $0 is NSPanel }.forEach { $0.close() }
print("About menu and native panel: opened successfully")
let helpMenu = testApp.mainMenu?.items.last?.submenu
precondition(helpMenu?.title == tr("help") && helpMenu?.items.contains(where: { $0.title == tr("syntax") }) == true, "Help menu is missing")
let fileMenu = testApp.mainMenu?.items.first(where: { $0.submenu?.title == tr("file") })?.submenu
precondition(fileMenu?.items.contains(where: { $0.title == tr("exportPdf") && $0.action == #selector(AppDelegate.exportPDF(_:)) }) == true, "PDF export menu is missing")
let formatPanel = NSSavePanel()
formatPanel.nameFieldStringValue = "example.md"
let formatChooser = SaveFormatChooser(panel: formatPanel)
formatChooser.popup.selectItem(at: 1)
_ = NSApp.sendAction(formatChooser.popup.action!, to: formatChooser, from: formatChooser.popup)
precondition(formatPanel.allowedContentTypes == [.pdf] && formatPanel.nameFieldStringValue == "example.pdf", "Save As did not switch to PDF")
formatChooser.popup.selectItem(at: 0)
_ = NSApp.sendAction(formatChooser.popup.action!, to: formatChooser, from: formatChooser.popup)
precondition(formatPanel.nameFieldStringValue == "example.md", "Save As did not switch back to Markdown")
let helpURL = URL(string: testDelegate.server.origin + "help.html")!
let helpWindow = MarkdownHelpWindow(url: helpURL, theme: "solarized-dark")
testDelegate.markdownHelp = helpWindow
precondition(helpWindow.window.title == tr("syntax") && !helpWindow.window.isReleasedWhenClosed)
let helpDeadline = Date(timeIntervalSinceNow: 8)
var helpTitle: String?
while helpTitle != tr("syntax") && Date() < helpDeadline {
    var checked = false
    helpWindow.web.evaluateJavaScript("document.querySelector('h1')?.textContent || ''") { result, _ in
        helpTitle = result as? String
        checked = true
    }
    while !checked && Date() < helpDeadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
    if helpTitle != tr("syntax") { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1)) }
}
precondition(helpTitle == tr("syntax"), "Help page did not load")
helpWindow.window.performClose(nil)
print("Help menu and Markdown guide: loaded successfully")
let previousTheme = preferences.string(forKey: "theme")
preferences.set("solarized-dark", forKey: "theme")
let fixtureURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("build/lifecycle-test/startup.md")
try "# 启动测试\n\n公式 $x^2$".write(to: fixtureURL, atomically: true, encoding: .utf8)
let startTime = Date()
let startupDocument = try DocumentWindow(server: testDelegate.server, url: fixtureURL)
testDelegate.track(startupDocument)
precondition(!startupDocument.loadingView.isHidden, "Loading cover must be visible initially")
let deadline = Date(timeIntervalSinceNow: 12)
while !startupDocument.loadingView.isHidden && Date() < deadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.005))
}
precondition(startupDocument.ready && startupDocument.loadingView.isHidden, "WebView did not finish startup")
print("WebView startup measured: \(Int(Date().timeIntervalSince(startTime) * 1000)) ms (off-screen test)")
var actualTheme: String?
var actualBackground: String?
var evaluationFinished = false
startupDocument.web.evaluateJavaScript("[document.documentElement.dataset.theme, getComputedStyle(document.documentElement).backgroundColor]") { result, error in
    if let values = result as? [String], values.count == 2 {
        actualTheme = values[0]
        actualBackground = values[1]
    }
    evaluationFinished = true
}
let evaluationDeadline = Date(timeIntervalSinceNow: 5)
while !evaluationFinished && Date() < evaluationDeadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
}
precondition(actualTheme == "dark" && actualBackground == "rgb(0, 43, 54)", "Saved dark theme was not applied before startup completed")
var previewTitle: String?
let previewDeadline = Date(timeIntervalSinceNow: 8)
while previewTitle != "启动测试" && Date() < previewDeadline {
    var checked = false
    startupDocument.web.evaluateJavaScript("document.querySelector('#preview h1')?.textContent || ''") { result, _ in
        previewTitle = result as? String
        checked = true
    }
    while !checked && Date() < previewDeadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
    if previewTitle != "启动测试" { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1)) }
}
precondition(previewTitle == "启动测试", "Document preview did not load")
print("Document preview loaded in \(Int(Date().timeIntervalSince(startTime) * 1000)) ms (off-screen test)")
var outlineState: [String]?
var outlineChecked = false
startupDocument.web.evaluateJavaScript("document.querySelector('#outline-toggle').click(); [document.querySelector('#outline-toggle').getAttribute('aria-expanded'), document.querySelector('.outline-entry')?.textContent || '']") { value, _ in
    outlineState = value as? [String]
    outlineChecked = true
}
let outlineDeadline = Date(timeIntervalSinceNow: 5)
while !outlineChecked && Date() < outlineDeadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
precondition(outlineState == ["true", "启动测试"], "Native preview outline did not open or list the document heading")
print("Native preview outline: opened and listed the heading")
// Reload via the toolbar and verify both the rendered text and the format of the next save.
let originalBytes = try Data(contentsOf: fixtureURL)
let externalText = "# Reloaded from disk\r\n"
let externalBytes = Data([0xfe, 0xff]) + externalText.data(using: .utf16BigEndian)!
func reloadFixture(_ bytes: Data, heading: String) throws {
    try bytes.write(to: fixtureURL, options: .atomic)
    startupDocument.web.evaluateJavaScript("document.querySelector('#reload-file').click()")
    var loaded = false
    let limit = Date(timeIntervalSinceNow: 5)
    while !loaded && Date() < limit {
        startupDocument.web.evaluateJavaScript("document.querySelector('#preview h1')?.textContent") { result, _ in
            loaded = result as? String == heading
        }
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    precondition(loaded && startupDocument.text == startupDocument.savedText)
}
try reloadFixture(externalBytes, heading: "Reloaded from disk")
precondition(startupDocument.save())
let savedReloadedBytes = try Data(contentsOf: fixtureURL)
precondition(savedReloadedBytes == externalBytes, "Reload lost UTF-16 byte order, BOM or line endings")
try reloadFixture(originalBytes, heading: "启动测试")
print("Native reload: external content loaded and saved in its original format")

let originalLanguage = preferences.string(forKey: "language")
let choice = NSMenuItem(); choice.representedObject = "ja"
testDelegate.chooseLanguage(choice)
precondition(preferences.string(forKey: "language") == "ja", "Language choice was not saved")
precondition(testApp.mainMenu?.items.first(where: { $0.submenu?.title == tr("file") }) != nil, "Native menu did not change language")
var localized = false
let languageDeadline = Date(timeIntervalSinceNow: 5)
while !localized && Date() < languageDeadline {
    var checked = false
    startupDocument.web.evaluateJavaScript("document.documentElement.lang") { result, _ in localized = (result as? String) == "ja"; checked = true }
    while !checked && Date() < languageDeadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
}
precondition(localized, "Web toolbar did not change language")
if let originalLanguage = originalLanguage { preferences.set(originalLanguage, forKey: "language") } else { preferences.removeObject(forKey: "language") }
testDelegate.setupMenus()
print("Native menu, language preference and WebView: localized successfully")

// Exercise the same encoded Unicode paths used by Markdown exports.
let imagesFolder = fixtureURL.deletingLastPathComponent().appendingPathComponent("图片和附件")
try FileManager.default.createDirectory(at: imagesFolder, withIntermediateDirectories: true)
let sampleImage = try Data(contentsOf: URL(fileURLWithPath: "macos/assets/MarkdownDocument.png"))
for name in ["image 5.png", "100%.png", "a%20b.png"] { try sampleImage.write(to: imagesFolder.appendingPathComponent(name)) }
let imageMarkdown = "![space](图片和附件/image%205.png)\n\n![percent](图片和附件/100%25.png)\n\n![literal](图片和附件/a%2520b.png)"
startupDocument.send(["type":"document", "text":imageMarkdown, "base":testDelegate.server.origin + "doc/\(startupDocument.id)/"])
func loadedImageCount(_ document: DocumentWindow, expected: Int, timeout: TimeInterval = 12) -> Int {
    let deadline = Date(timeIntervalSinceNow: timeout)
    var count = -1
    while Date() < deadline {
        var checked = false
        document.web.evaluateJavaScript("Array.from(document.querySelectorAll('#preview img')).filter(i => i.complete && i.naturalWidth > 0).length") { result, _ in
            count = (result as? NSNumber)?.intValue ?? -1
            checked = true
        }
        while !checked && Date() < deadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
        if count == expected { return count }
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    return count
}
precondition(loadedImageCount(startupDocument, expected: 3) == 3, "Encoded local images did not load")
print("Preview: encoded Unicode, spaces and percent characters loaded")
if let documentPath = ProcessInfo.processInfo.environment["MARKDOWNRE_TEST_DOCUMENT"] {
    let sample = try DocumentWindow(server: testDelegate.server, url: URL(fileURLWithPath: documentPath))
    let expected = Int(ProcessInfo.processInfo.environment["MARKDOWNRE_EXPECTED_IMAGES"] ?? "0") ?? 0
    precondition(expected > 0 && loadedImageCount(sample, expected: expected, timeout: 30) == expected, "Images in the supplied document did not all load")
    sample.window.performClose(nil)
    print("Preview: all \(expected) local images in the supplied document loaded")
}

let imageURL = fixtureURL.deletingLastPathComponent().appendingPathComponent("icon.png")
try Data(contentsOf: URL(fileURLWithPath: "macos/assets/MarkdownDocument.png")).write(to: imageURL)
let exportText = "# PDF export validation\n\nPath: \"/Users/me/com~apple~CloudDocs\"\n\nFormula: $x^2+y^2=z^2$\n\n| Name | Value |\n|---|---|\n| Example | 42 |\n\n![local image](icon.png)\n\n" + (1...50).map { "## Section \($0)\n\nParagraph with **bold** and `code`.\n\n" }.joined() + "End of exported document."
startupDocument.send(["type":"document", "text":exportText, "base":testDelegate.server.origin + "doc/\(startupDocument.id)/"])
let pdfURL = fixtureURL.deletingLastPathComponent().appendingPathComponent("export-check.pdf")
var exportResult: Bool?
startupDocument.exportPDF(to: pdfURL) { exportResult = $0 }
let exportDeadline = Date(timeIntervalSinceNow: 30)
while exportResult == nil && Date() < exportDeadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
precondition(exportResult == true, "PDF export failed or timed out")
guard let pdf = PDFDocument(url: pdfURL) else { fatalError("Exported PDF could not be read") }
precondition(pdf.pageCount > 1, "Long document did not paginate")
let extracted = (0..<pdf.pageCount).compactMap { pdf.page(at: $0)?.string }.joined(separator: "\n")
precondition(extracted.contains("PDF export validation") && extracted.contains("End of exported document") && extracted.contains("Example"), "Export lost document content")
precondition(extracted.contains("com~apple~CloudDocs"), "Quoted literal path was altered in PDF export")
precondition(!extracted.contains("窗口布局和主题"), "Toolbar leaked into export")
precondition(!extracted.contains("目录"), "Outline leaked into PDF export")
print("PDF export: \(pdf.pageCount) pages, full document and table present")
func exportTableFixture(_ markdown: String, name: String) -> PDFDocument {
    startupDocument.send(["type":"document", "text":markdown, "base":testDelegate.server.origin + "doc/\(startupDocument.id)/"])
    let url = fixtureURL.deletingLastPathComponent().appendingPathComponent(name + ".pdf")
    var result: Bool?
    startupDocument.exportPDF(to: url) { result = $0 }
    let deadline = Date(timeIntervalSinceNow: 30)
    while result == nil && Date() < deadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
    precondition(result == true, "Table fixture export failed")
    guard let document = PDFDocument(url: url) else { fatalError("Table fixture PDF is invalid") }
    return document
}
let filler = (1...18).map { "Filler paragraph \($0).\n\n" }.joined()
let shortTable = "| ShortHeadA | ShortHeadB |\n|---|---|\n" + (1...4).map { "| ShortRow\($0) | Value |\n" }.joined()
let shortPDF = exportTableFixture("# Short table\n\n" + filler + shortTable, name: "table-short")
// PDF text extractors may include text outside a clipping region. Inspect the
// rendered page instead, so the assertions match what readers actually see.
func visibleText(_ page: PDFPage) -> String {
    let bounds = page.bounds(for: .mediaBox)
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(bounds.width * 2), pixelsHigh: Int(bounds.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!.cgContext
    context.setFillColor(NSColor.white.cgColor)
    context.fill(CGRect(x: 0, y: 0, width: bounds.width * 2, height: bounds.height * 2))
    context.scaleBy(x: 2, y: 2)
    page.draw(with: .mediaBox, to: context)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    try! VNImageRequestHandler(cgImage: bitmap.cgImage!).perform([request])
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}
let revisionPDF = exportTableFixture("# Revision\n\n| Version | Date | Maintainer | Summary |\n|---|---|---|---|\n| **V20261105** | 2026-11-05 | Daichenyu + Codex | Rightmost RIGHTEND |\n", name: "table-column-widths")
let revisionVisible = (0..<revisionPDF.pageCount).map { visibleText(revisionPDF.page(at: $0)!) }.joined(separator: "\n")
precondition(revisionVisible.contains("RIGHTEND"), "The rightmost table column was clipped in the PDF")
print("PDF table width: rightmost column visible")
let shortPages = (0..<shortPDF.pageCount).map { visibleText(shortPDF.page(at: $0)!) }
let shortHeaders = shortPages.filter { $0.contains("ShortHeadA") }
precondition(shortHeaders.count == 1 && shortHeaders[0].contains("ShortRow1") && shortHeaders[0].contains("ShortRow4"), "A page-sized table must remain on one page")
let sectionFiller = (1...16).map { "Opening filler \($0).\n\n" }.joined()
let sectionText = "# Document\n\n" + sectionFiller + "## TopicHeading\n\nChapter introduction.\n\n" + shortTable + "\n## NextHeading\n\nNext paragraph.\n"
let sectionPDF = exportTableFixture(sectionText, name: "heading-section")
let sectionPages = (0..<sectionPDF.pageCount).map { visibleText(sectionPDF.page(at: $0)!) }
let topicPages = sectionPages.filter { $0.contains("TopicHeading") }
precondition(topicPages.count == 1 && topicPages[0].contains("Chapter introduction") && topicPages[0].contains("ShortHeadA") && topicPages[0].contains("ShortRow4"), "A short chapter must keep its heading, introduction and table together")
let narrativePDF = exportTableFixture("# Document\n\n" + sectionFiller + "## NarrativeHeading\n\nFirst chapter paragraph.\n\nSecond chapter paragraph.\n", name: "heading-paragraphs")
let narrativePages = (0..<narrativePDF.pageCount).map { visibleText(narrativePDF.page(at: $0)!) }
let narrative = narrativePages.filter { $0.contains("NarrativeHeading") }
precondition(narrative.count == 1 && narrative[0].contains("First chapter paragraph") && narrative[0].contains("Second chapter paragraph"), "A short text chapter must stay together")
print("PDF sections: heading, introduction and short table kept together")
let nestedTail = (1...30).map { "Later paragraph \($0).\n\n" }.joined()
let nestedText = "# Document\n\n" + sectionFiller + "## ParentHeading\n\nParent introduction.\n\n### ChildHeading\n\n" + shortTable + "\n### LaterHeading\n\n" + nestedTail
let nestedPDF = exportTableFixture(nestedText, name: "heading-nested")
let nestedPages = (0..<nestedPDF.pageCount).map { visibleText(nestedPDF.page(at: $0)!) }
let parentPages = nestedPages.filter { $0.contains("ParentHeading") }
precondition(nestedPDF.pageCount > 2 && parentPages.count == 1 && parentPages[0].contains("Parent introduction") && parentPages[0].contains("ChildHeading") && parentPages[0].contains("ShortHeadA") && parentPages[0].contains("ShortRow4"), "Parent heading and introduction must stay with the first subsection")
print("PDF nested sections: parent heading and introduction kept with first subsection")
let longTable = "| LongHeadA | LongHeadB |\n|---|---|\n" + (1...90).map { "| LongRow\($0) | Value |\n" }.joined()
let longPDF = exportTableFixture("# Long table\n\n" + filler + "## LongHeading\n\n" + longTable, name: "table-long")
let longPages = (0..<longPDF.pageCount).map { visibleText(longPDF.page(at: $0)!) }
let tablePages = longPages.filter { $0.contains("LongRow") }
precondition(tablePages.count > 1, "Long table did not span pages")
precondition(longPages.allSatisfy { $0.contains("LongHeadA") == $0.contains("LongRow") }, "Each table page must show a header and body row together")
precondition(longPages.contains { $0.contains("LongHeading") && $0.contains("LongHeadA") && $0.contains("LongRow1") }, "A long chapter heading must stay with its opening table rows")
let nestedLongPDF = exportTableFixture("# Document\n\n" + sectionFiller + "## ParentLong\n\nParent introduction.\n\n### ChildLong\n\n" + longTable, name: "heading-nested-long")
let nestedLongPages = (0..<nestedLongPDF.pageCount).map { visibleText(nestedLongPDF.page(at: $0)!) }
precondition(nestedLongPages.contains { $0.contains("ParentLong") && $0.contains("Parent introduction") && $0.contains("ChildLong") && $0.contains("LongHeadA") && $0.contains("LongRow1") }, "Parent and child headings must stay with the opening of a long table")
for fixture in [sectionPDF, narrativePDF, nestedPDF, nestedLongPDF] {
    precondition(fixture.page(at: 0)?.string?.contains("Document") == true,
                 "A collapsed heading margin created an empty first page")
}
let rowPattern = try NSRegularExpression(pattern: "LongRow([0-9]+)")
let allTableText = longPages.joined(separator: "\n") as NSString
let rows = rowPattern.matches(in: allTableText as String, range: NSRange(location: 0, length: allTableText.length)).compactMap { Int(allTableText.substring(with: $0.range(at: 1))) }
// OCR occasionally confuses individual digits; check the page-boundary rows
// and overall row count without requiring perfect character recognition.
precondition(rows.count >= 87 && [1, 20, 21, 40, 41, 60, 61, 80, 81, 90].allSatisfy(rows.contains), "Table boundary rows are missing; recognized \(rows)")
print("PDF tables: short table kept intact; long-table headers repeated on \(tablePages.count) pages")

// A disk-backed file with 90k hidden lines has three non-empty print batches.
// A full snapshot, rendering the comment, or printing empty batches would all
// make this a very different document.
func checkDiskPDF(stress: Bool = false) throws {
    let directory = fixtureURL.deletingLastPathComponent()
    let name = stress ? "print-visible" : "print-batches"
    let markdown = directory.appendingPathComponent(name + ".md")
    let destination = directory.appendingPathComponent(name + ".pdf")
    let count = stress ? 90_000 : 500
    func label(_ i: Int) -> String { String(format: stress ? "BatchRow%05d" : "BatchItem%04d", i) }
    do {
        let hidden = stress ? "" : "<!--\n" + String(repeating: "HiddenRecord\n", count: 90_000) + "-->\n\n"
        let rows = (1...count).map(label).joined(separator: stress ? "\n" : "\n\n")
        try (hidden + rows).write(to: markdown, atomically: true, encoding: .utf8)
    }
    let document = try DocumentWindow(server: testDelegate.server, url: markdown)
    let deadline = Date(timeIntervalSinceNow: stress ? 900 : 45)
    while !document.loadingView.isHidden && Date() < deadline {
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    precondition(document.ready && document.source != nil)
    var completed: Bool?
    document.exportPDF(to: destination) { completed = $0 }
    while completed == nil && Date() < deadline {
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    guard completed == true, let pdf = PDFDocument(url: destination) else { fatalError("Disk PDF export failed") }
    precondition(stress ? pdf.pageCount >= 209 : (10...40).contains(pdf.pageCount))
    var printed = 0
    for number in 0..<pdf.pageCount {
        autoreleasepool {
            let tokens = (pdf.page(at: number)?.string ?? "").split(whereSeparator: \.isWhitespace)
            precondition(!tokens.isEmpty, "Blank PDF sheet \(number + 1)")
            for token in tokens {
                printed += 1
                precondition(token == label(printed), "Out-of-order row \(printed) at sheet \(number + 1), got \(token)")
            }
        }
    }
    precondition(printed == count, "Missing PDF rows")
    let revision = DocumentRevision(destination)
    var cancelled: Bool?
    document.exportPDF(to: destination) { cancelled = $0 }
    document.window.performClose(nil)
    while cancelled == nil && Date() < deadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
    precondition(cancelled == false && revision == DocumentRevision(destination), "Closing an export replaced the previous PDF")
    print("PASS \(name) PDFKit verified \(printed) ordered markers over \(pdf.pageCount) nonempty pages")
}
try checkDiskPDF()
if ProcessInfo.processInfo.environment["MARKDOWNRE_PDF_STRESS"] == "1" { try checkDiskPDF(stress: true) }

// Exercise much narrower line gaps, both explicit Markdown line breaks and
// natural wrapping of one uninterrupted paragraph across physical pages.
func checkFlowPDF(_ name: String, prefix: String, count: Int, separator: String) {
    let rows = (1...count).map { String(format: prefix + "%04d", $0) }
    let pdf = exportTableFixture(rows.joined(separator: separator), name: name)
    let pages = (0..<pdf.pageCount).map { pdf.page(at: $0)?.string ?? "" }
    let printed = pages.flatMap { $0.split(whereSeparator: \.isWhitespace).map(String.init) }
    precondition(pages.count > 1 && pages.allSatisfy { $0.contains(prefix) } && printed == rows,
                 "\(name) repeated, dropped or reordered text at a page boundary")
    print("PDF flow: \(name) extracted \(printed.count) items in order across \(pages.count) nonempty pages")
}
checkFlowPDF("print-lines", prefix: "DenseItem", count: 600, separator: "  \n")
checkFlowPDF("print-wrapped", prefix: "FlowItem", count: 900, separator: " ")

let snapshotStart = Date()
var snapshotFinished = false
var snapshotError: Error?
var snapshotHasImage = false
startupDocument.web.takeSnapshot(with: nil) { image, error in
    snapshotHasImage = image != nil
    snapshotError = error
    snapshotFinished = true
}
let snapshotDeadline = Date(timeIntervalSinceNow: 3)
while !snapshotFinished && Date() < snapshotDeadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01)) }
precondition(snapshotFinished && snapshotHasImage && snapshotError == nil, "WebView could not prepare the first frame")
print("Off-screen first-frame snapshot prepared in \(Int(Date().timeIntervalSince(snapshotStart) * 1000)) ms")
if let previousTheme = previousTheme { preferences.set(previousTheme, forKey: "theme") }
else { preferences.removeObject(forKey: "theme") }
startupDocument.window.performClose(nil)
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
precondition(testDelegate.windows.isEmpty)
print("WebView startup: rendered content released the loading cover")
// Drive the same native menu items a user would select.
let menuDocs = try (0..<2).map { _ in try DocumentWindow(server: testDelegate.server, url: nil) }
menuDocs.forEach { testDelegate.track($0) }
let windowMenu = testApp.mainMenu!.items.compactMap { $0.submenu }.first { $0.title == tr("windowMenu") }!
windowMenu.delegate?.menuNeedsUpdate?(windowMenu)
let switches = windowMenu.items.filter { $0.action == #selector(AppDelegate.chooseDocumentWindow(_:)) }
precondition(switches.count == 2 && switches[0].title != switches[1].title)
precondition(NSApp.sendAction(switches[0].action!, to: switches[0].target, from: switches[0]))
let closeMenu = windowMenu.items.last!.submenu!
let target = closeMenu.items[1]
precondition(target.representedObject as? String == menuDocs[1].id)
menuDocs[1].text = "Unsaved change"
let cancel = Timer(timeInterval: 0.1, repeats: false) { _ in NSApp.stopModal(withCode: .alertSecondButtonReturn) }
RunLoop.main.add(cancel, forMode: .modalPanel)
precondition(NSApp.sendAction(target.action!, to: target.target, from: target))
precondition(testDelegate.windows.count == 2 && menuDocs[1].text == "Unsaved change")
menuDocs[1].text = menuDocs[1].savedText
precondition(NSApp.sendAction(target.action!, to: target.target, from: target))
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
windowMenu.delegate?.menuNeedsUpdate?(windowMenu)
precondition(testDelegate.windows.count == 1 && testDelegate.windows[0] === menuDocs[0])
precondition(windowMenu.items.last?.submenu?.items.count == 1)
menuDocs[0].window.performClose(nil)
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
windowMenu.delegate?.menuNeedsUpdate?(windowMenu)
precondition(windowMenu.items.count == 1 && !windowMenu.items[0].isEnabled)
print("Window menu: distinguished untitled documents, respected cancellation and closed the selected document")
for iteration in 0..<5 {
    weak var releasedDocument: DocumentWindow?
    autoreleasepool {
        let document = try! DocumentWindow(server: testDelegate.server, url: nil)
        releasedDocument = document
        precondition(!document.window.isReleasedWhenClosed)
        testDelegate.track(document)
        document.window.performClose(nil)
    }
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
    precondition(testDelegate.windows.isEmpty, "Closed document was not removed on iteration \(iteration)")
    precondition(releasedDocument == nil, "Closed document was retained on iteration \(iteration)")
}
print("Window lifecycle: 5 close operations completed without a crash or retained documents")

// Exercise the File menu both before and after the first WebView has painted.
func newFromMenu() -> DocumentWindow {
    let item = testApp.mainMenu!.items.compactMap(\.submenu).flatMap(\.items)
        .first { $0.action == #selector(AppDelegate.newDocument(_:)) }!
    precondition(item.keyEquivalent == "n" && item.keyEquivalentModifierMask == .command)
    let count = testDelegate.windows.count
    precondition(testApp.sendAction(item.action!, to: item.target, from: item))
    precondition(testDelegate.windows.count == count + 1)
    return testDelegate.windows.last!
}
let firstTab = newFromMenu()
let secondTab = newFromMenu()
let originalGroup = firstTab.group
precondition(firstTab.window === secondTab.window && originalGroup.selected === secondTab)
let tabDeadline = Date(timeIntervalSinceNow: 12)
while (firstTab.loadingView.isHidden == false || secondTab.loadingView.isHidden == false) && Date() < tabDeadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
}
precondition(firstTab.ready && secondTab.ready && originalGroup.selected === secondTab)
let pendingTab = newFromMenu()
let rapidTab = newFromMenu()
precondition(originalGroup.tabs == [firstTab,secondTab,pendingTab,rapidTab])
precondition(originalGroup.displayed === secondTab && originalGroup.selected === rapidTab)
precondition(!secondTab.container.isHidden && rapidTab.container.isHidden)
precondition(pendingTab.window === secondTab.window && rapidTab.window === secondTab.window)
// Closing the latest request must immediately select the preceding tab,
// and the closing renderer's eventual completion must not take focus.
originalGroup.closeTab(rapidTab)
precondition(originalGroup.selected === pendingTab && originalGroup.displayed === secondTab)
originalGroup.drag("start", doc:pendingTab, all:false)
let pendingDeadline = Date(timeIntervalSinceNow: 12)
while !pendingTab.loadingView.isHidden && Date() < pendingDeadline {
    precondition(originalGroup.displayed?.hasFrame == true, "Tab strip disappeared while creating a tab")
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
}
precondition(pendingTab.ready && pendingTab.hasFrame && originalGroup.displayed === secondTab)
originalGroup.drag("cancel", doc:pendingTab, all:false)
precondition(originalGroup.displayed === pendingTab && secondTab.container.isHidden)
originalGroup.closeTab(pendingTab)
precondition(originalGroup.selected === secondTab && originalGroup.displayed === secondTab)
print("New command kept the original window and a painted tab strip through rapid open and close")
secondTab.web.evaluateJavaScript("document.querySelector('.tab-select').click()")
let selectionDeadline = Date(timeIntervalSinceNow: 8)
while originalGroup.selected !== firstTab && Date() < selectionDeadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
}
precondition(originalGroup.selected === firstTab && secondTab.container.isHidden)
firstTab.text = "unsaved"
let firstWeb = firstTab.web
let stripDeadline = Date(timeIntervalSinceNow: 8)
while firstTab.tabLayout?.count != 2 && Date() < stripDeadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
}
precondition(firstTab.tabLayout?.count == 2)
let barEnd = NSPoint(x:originalGroup.window.frame.maxX - 8, y:originalGroup.window.frame.maxY - 36)
originalGroup.drop(firstTab, all:false, at:barEnd)
precondition(originalGroup.tabs == [secondTab,firstTab] && originalGroup.selected === firstTab)
originalGroup.drag("start", doc:firstTab, all:false)
originalGroup.drag("cancel", doc:firstTab, all:false)
originalGroup.drag("end", doc:firstTab, all:false, index:0)
precondition(originalGroup.tabs == [secondTab,firstTab])
originalGroup.drop(firstTab, all:false, at:NSPoint(x:originalGroup.window.frame.minX + 35, y:barEnd.y))
precondition(originalGroup.tabs == [firstTab,secondTab] && originalGroup.displayed === firstTab)
precondition(firstTab.web === firstWeb && firstTab.text == "unsaved")
print("Tabs: reordered in place at both ends, cancelled without moving, retained WebView and unsaved changes")
originalGroup.drop(firstTab, all:false, at:NSPoint(x:-20000,y:-20000))
let detached = firstTab.group
precondition(detached !== originalGroup && originalGroup.selected === secondTab)
precondition(firstWeb.window === detached.window && firstTab.text == "unsaved")
let thirdTab = newFromMenu()
precondition(thirdTab.group === detached)
precondition(detached.displayed === firstTab && !firstTab.container.isHidden && thirdTab.container.isHidden)
// Leave part of each window exposed, then hit-test the document and title bar.
originalGroup.window.setFrame(NSRect(x:20,y:55,width:650,height:500),display:true)
detached.window.setFrame(NSRect(x:490,y:155,width:650,height:500),display:true)
let thirdDeadline = Date(timeIntervalSinceNow: 12)
while !thirdTab.loadingView.isHidden && Date() < thirdDeadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
}
let sourceFrame = originalGroup.window.frame
detached.drop(firstTab, all:false, at:NSPoint(x:sourceFrame.minX + 50,y:sourceFrame.midY))
precondition(originalGroup.tabs == [secondTab,firstTab] && detached.tabs == [thirdTab])
let targetFrame = detached.window.frame
originalGroup.drop(firstTab, all:true, at:NSPoint(x:targetFrame.midX,y:targetFrame.maxY - 25), titleBar:true)
precondition(!originalGroup.window.isVisible && originalGroup.tabs.isEmpty)
precondition(detached.tabs == [thirdTab,secondTab,firstTab] && detached.selected === firstTab)
precondition(firstWeb === firstTab.web && firstWeb.window === detached.window && firstTab.text == "unsaved")
firstTab.text = firstTab.savedText
detached.closeTab(firstTab)
precondition(detached.selected === secondTab && detached.tabs.count == 2)
detached.window.performClose(nil)
RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
precondition(testDelegate.windows.isEmpty)
print("Tabs: opened, selected via WebKit, detached, moved, merged and closed with editor state intact")
