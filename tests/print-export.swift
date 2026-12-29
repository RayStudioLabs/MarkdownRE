// Run the app's PDF consumer directly, with no WebView, windows or user files.
extension PDFOutput {
    var stagedFile: URL { temporary }
    func simulateFailedWrite() throws { try file.close() }
}
let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
defer { try? FileManager.default.removeItem(at: root) }
let destination = root.appendingPathComponent("report.pdf")
let previous = Data("previous version".utf8)
let replacement = Data("newer external version".utf8)
enum Scenario { case save, cancel, conflict, failedWrite }
func exercise(_ scenario: Scenario) throws -> URL {
    let output = try PDFOutput(destination)
    let context = try output.context(media: CGRect(x: 0, y: 0, width: 400, height: 600))
    let before = try? Data(contentsOf: destination)
    for i in 0..<200 {
        context.beginPDFPage(nil)
        context.fill(CGRect(x: i, y: i, width: 40, height: 50))
        context.endPDFPage()
    }
    let size = DocumentRevision(output.stagedFile)?.size ?? 0
    precondition(size > 4096, "PDF data was retained in memory until the document closed")
    precondition((try? Data(contentsOf: destination)) == before)
    if scenario == .conflict { try replacement.write(to: destination, options: .atomic) }
    if scenario == .failedWrite { try output.simulateFailedWrite() }
    context.closePDF()
    if scenario == .save {
        try output.commit()
        precondition(CGPDFDocument(destination as CFURL)?.numberOfPages == 200)
    } else if scenario != .cancel {
        if scenario == .failedWrite { precondition(output.failure != nil) }
        do { try output.commit(); preconditionFailure("Failed export replaced the destination") }
        catch { /* expected */ }
    }
    return output.stagedFile
}
for scenario in [Scenario.save, .save, .cancel, .conflict, .failedWrite] {
    if scenario != .save { try previous.write(to: destination, options: .atomic) }
    let temporary = try autoreleasepool { try exercise(scenario) }
    precondition(!FileManager.default.fileExists(atPath: temporary.deletingLastPathComponent().path))
    if scenario != .save {
        precondition((try? Data(contentsOf: destination)) == (scenario == .conflict ? replacement : previous))
    }
}
