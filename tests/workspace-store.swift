// The Node harness supplies a private directory, independent of the app's profile.
let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let fm = FileManager.default

func check(_ value: @autoclosure () throws -> Bool, line: Int = #line) throws {
    guard try value() else { fatalError("Workspace assertion failed on line \(line)") }
}
func reject(_ operation: () throws -> Void, line: Int = #line) {
    do { try operation(); fatalError("Expected a failure on line \(line)") } catch {}
}
func mode(_ url: URL) throws -> Int {
    (try fm.attributesOfItem(atPath: url.path)[.posixPermissions] as! NSNumber).intValue
}
func small(_ document: RestoredDocument) -> String {
    guard case let .text(text, _, _) = document.source else { fatalError("Expected a short document") }
    return text
}
func window(_ tabs: [WorkspaceTab]) -> WorkspaceState {
    WorkspaceState(windows:[WorkspaceWindow(frame:CGRect(x:5, y:10, width:680, height:450), selected:0, tabs:tabs)])
}
func tab(_ text: String, _ file: URL? = nil, modified: Bool = true) -> WorkspaceTab {
    WorkspaceTab(token:UUID(), path:file?.path, layout:"editor", modified:modified,
                 mark:Data(), newline:"\n", revision:file.flatMap(DocumentRevision.init), payload:.small(text))
}

let folder = root.appendingPathComponent("profile")
let store = WorkspaceStore(in:folder)
let original = root.appendingPathComponent("original.md")
let directory = store.bodyURL(UUID()).deletingLastPathComponent()
let sourceText = "磁盘第一版"
let draftText = "\u{feff}# Draft 🪴\nnever-in-manifest\n"
try Data(sourceText.utf8).write(to:original)
try check(store.load().windows.isEmpty)
let sourceTab = tab(sourceText,original,modified:false)
let draft = tab(draftText,original)
let empty = tab("")
var session = window([draft, sourceTab, empty])
try store.save(session)
try check(mode(store.file) == 0o600)
try check(mode(directory) == 0o700)
let manifest = try Data(contentsOf:store.file)
try check(!String(decoding:manifest,as:UTF8.self).contains("never-in-manifest"))
let opened = try WorkspaceStore(in:folder).load()
let tabs = opened.windows[0].tabs
let urls = tabs.map { store.bodyURL($0.body!.id) }
for url in urls { try check(mode(url) == 0o600) }
try check(small(store.restore(tabs[0])).utf16.elementsEqual(draftText.utf16))
try check(small(store.restore(tabs[2])).isEmpty)
session.windows[0].selected = 2
session.windows[0].tabs[1].layout = "vertical"
try store.save(session)
for (index, url) in urls.enumerated() { try check(DocumentRevision(url) == tabs[index].body!.stamp) }

// A clean original takes precedence. A dirty tab keeps its own version.
let newText = "disk changed after quit"
try Data(newText.utf8).write(to:original,options:.atomic)
let restored = try store.restore(tabs[0])
try check(restored.recovered && restored.notice == "workspaceConflict" && small(restored) == draftText)
try check(small(store.restore(tabs[1])) == newText)
try check(String(contentsOf:original,encoding:.utf8) == newText)
try fm.removeItem(at:original)
let missing = try store.restore(tabs[1])
try check(missing.recovered && missing.notice == "workspaceRecovered" && small(missing) == sourceText)
try Data([0xff, 0xfe, 0x01]).write(to:original)
try check(small(store.restore(tabs[1])) == sourceText)
try Data(newText.utf8).write(to:original)

// A named draft can be temporarily unreadable even when its stamp and
// the original are available. Do not replace the draft with the original.
try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath:urls[0].path)
if !fm.isReadableFile(atPath:urls[0].path) {
    reject { _ = try store.restore(tabs[0]) }
}
try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath:urls[0].path)
try check(small(store.restore(tabs[0])) == draftText)

// Same-length corruption must not be silently accepted, or deleted.
var bad = try Data(contentsOf:urls[0])
bad[bad.count-2] ^= 1
try bad.write(to:urls[0])
let fallback = try store.restore(tabs[0])
try check(!fallback.recovered && small(fallback) == newText && fallback.notice == "workspaceDraftFailed")
store.preserve(tabs[0].token)
try fm.removeItem(at:urls[2])
reject { _ = try store.restore(tabs[2]) }
try store.save(session)
let repaired = try WorkspaceStore(in:folder).load().windows[0].tabs
try check(repaired[0].body?.id != tabs[0].body?.id && repaired[2].body?.id != tabs[2].body?.id)
try check(Data(contentsOf:urls[0]) == bad)
try check(small(store.restore(repaired[0])) == draftText)

// Replace a retired body with a directory. Clean-up may not descend into it.
try fm.removeItem(at:urls[1])
try fm.createDirectory(at:urls[1],withIntermediateDirectories:false)
let unrelated = urls[1].appendingPathComponent("keep.md")
try Data("unrelated".utf8).write(to:unrelated)
try store.save(WorkspaceState())
try check(String(contentsOf:unrelated,encoding:.utf8) == "unrelated")
try check(!fm.fileExists(atPath:store.bodyURL(repaired[2].body!.id).path))

// A large document with a surrogate pair across a page boundary stays paged.
let big = root.appendingPathComponent("big.md")
let page = String(repeating:"x",count:DocumentCache.maxRange-1) + "😄\n"
let large = String(repeating:page,count:5)
try Data(large.utf8).write(to:big)
var bigTab = tab("unused")
bigTab.payload = .paged(try DocumentCache(big).snapshot)
try store.save(window([bigTab]))
try fm.removeItem(at:big)
let largeState = try WorkspaceStore(in:folder).load()
let saved = largeState.windows[0].tabs[0]
guard case .preview(let cache) = try store.restore(saved).source else { fatalError("Materialized large draft") }
try check(cache.length == large.utf16.count)
try check(cache.read(start:cache.length-4, length:4) == "x😄\n")
try check(cache.read(start:DocumentCache.maxRange-2,length:4) == "x😄\n")
try store.save(largeState) // No in-memory payload for the inactive tab.
try check(WorkspaceStore(in:folder).load().windows[0].tabs[0].body!.id == saved.body!.id)

// A stale writer must roll back all newly written files, not the published state.
let stale = WorkspaceStore(in:folder)
_ = try stale.load()
try store.save(window([tab("published")]))
let latest = try Data(contentsOf:store.file)
let before = try fm.contentsOfDirectory(atPath:directory.path).sorted()
reject { try stale.save(window([tab("stale"), tab("unpublished")])) }
try check(Data(contentsOf:store.file) == latest)
try check(fm.contentsOfDirectory(atPath:directory.path).sorted() == before)
try check(!fm.contentsOfDirectory(atPath:folder.path).contains(where: { $0.hasSuffix(".tmp") }))

// A broken manifest is backed up byte-for-byte before a new session replaces it.
let corrupt = Data("{broken".utf8)
try corrupt.write(to:store.file,options:.atomic)
let repair = WorkspaceStore(in:folder)
reject { _ = try repair.load() }
try repair.save(WorkspaceState())
let backups = try fm.contentsOfDirectory(atPath:folder.path).filter { $0.hasPrefix("workspace-backup-") }
try check(backups.count == 1 && Data(contentsOf:folder.appendingPathComponent(backups[0])) == corrupt)
try check(fm.contentsOfDirectory(atPath:directory.path).sorted() == before)

// Do not follow a substituted draft directory or publish half a session.
let blocked = WorkspaceStore(in:root.appendingPathComponent("blocked"))
_ = try blocked.load()
try blocked.save(WorkspaceState())
let linked = blocked.bodyURL(UUID()).deletingLastPathComponent()
let elsewhere = root.appendingPathComponent("elsewhere")
try fm.createDirectory(at:elsewhere,withIntermediateDirectories:false)
try fm.createSymbolicLink(at:linked,withDestinationURL:elsewhere)
let intact = tab(newText,original,modified:false)
try blocked.save(window([intact]))
let previous = try Data(contentsOf:blocked.file)
reject { try blocked.save(window([intact, draft])) }
try fm.removeItem(at:original)
reject { try blocked.save(window([intact])) }
try check(Data(contentsOf:blocked.file) == previous)
try check(fm.contentsOfDirectory(atPath:elsewhere.path).isEmpty)

// A symlink at the manifest destination must not replace a different file.
let links = WorkspaceStore(in:root.appendingPathComponent("links"))
_ = try links.load()
try fm.createDirectory(at:links.file.deletingLastPathComponent(),withIntermediateDirectories:false)
try fm.createSymbolicLink(at:links.file,withDestinationURL:store.file)
let preserved = try Data(contentsOf:store.file)
reject { try links.save(WorkspaceState()) }
reject { _ = try links.load() }
try check(Data(contentsOf:store.file) == preserved)

// A blocked profile at startup should recover without a restart once it is writable.
let retryFolder = root.appendingPathComponent("retry")
let retry = WorkspaceStore(in:retryFolder)
try Data("occupied".utf8).write(to:retryFolder)
reject { _ = try retry.load() }
try fm.removeItem(at:retryFolder)
try fm.createDirectory(at:retryFolder,withIntermediateDirectories:false)
try retry.save(window([empty,tab("inactive")]))
let inactive = try retry.load()
let inactiveBody = retry.bodyURL(inactive.windows[0].tabs[1].body!.id)
let lastGood = try Data(contentsOf:retry.file)
let savedBody = try Data(contentsOf:inactiveBody)
try fm.removeItem(at:inactiveBody)
do {
    try retry.save(inactive)
    fatalError("Published a missing inactive draft")
} catch let missing as UnavailableWorkspaceDraft {
    try check(missing.position == 2)
}
try check(Data(contentsOf:retry.file) == lastGood)
var changedBody = savedBody
changedBody[changedBody.count-1] ^= 1
try changedBody.write(to:inactiveBody)
reject { try retry.save(inactive) }
try check(Data(contentsOf:retry.file) == lastGood)
try savedBody.write(to:inactiveBody,options:.atomic)
try retry.save(inactive)
try check(small(retry.restore(inactive.windows[0].tabs[1])) == "inactive")
