import Foundation
import CoreGraphics
import CryptoKit
import Darwin

// Only small, versioned metadata is decoded at launch. A body is immutable
// once published. A different tab order or selection can reuse it as-is.
struct WorkspaceState: Codable {
    var version = 1
    var active = 0
    var windows: [WorkspaceWindow] = []
}

struct WorkspaceWindow: Codable {
    var frame: CGRect
    var selected: Int
    var tabs: [WorkspaceTab]
}

struct WorkspaceTab: Codable {
    var token: UUID
    var path: String?
    var layout: String
    var modified: Bool
    var mark: Data
    var newline: String
    var revision: DocumentRevision?
    var body: WorkspaceBody?

    static let layouts = ["preview", "editor", "horizontal", "vertical"]

    var url: URL? { path.map { URL(fileURLWithPath: $0) } }

    // Never encode the actual text, or persist a path to the temporary
    // editing cache. The token changes with content, not window metadata.
    enum Payload {
        case small(String)
        case paged(DocumentCache.Snapshot)
    }
    var payload: Payload?
    private enum CodingKeys: String, CodingKey {
        case token, path, layout, modified, mark, newline, revision, body
    }
}

struct WorkspaceBody: Codable {
    let id: UUID
    let checksum: Data
    let stamp: DocumentRevision
}

struct RestoredDocument {
    let source: DocumentSource
    let recovered: Bool
    let notice: String?
}

struct UnavailableWorkspaceDraft: Error {
    let name: String?
    let position: Int
}

final class WorkspaceStore {
    let file: URL
    private let directory: URL
    private let maxManifestBytes = 16 * 1024 * 1024
    // Accessed only by the serialized writer, after load().
    private var committed: [UUID: WorkspaceBody] = [:]
    private var manifestRevision: DocumentRevision?
    private var canWrite = false

    static var folder: URL {
        let development = Bundle.main.bundleIdentifier == "org.markdownre.app.development"
        return URL.applicationSupportDirectory.appendingPathComponent(
            development ? "MarkdownRE Development" : "MarkdownRE", isDirectory: true)
    }

    init(in folder: URL) {
        file = folder.appendingPathComponent("workspace-v1.json")
        directory = folder.appendingPathComponent("workspace-v1.documents", isDirectory: true)
    }

    func bodyURL(_ id: UUID) -> URL { directory.appendingPathComponent(id.uuidString + ".md") }

    private func isDirectory(_ url: URL) -> Bool {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return attributes?[.type] as? FileAttributeType == .typeDirectory
    }

    private func stamp(_ url: URL) -> DocumentRevision? {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        guard attributes?[.type] as? FileAttributeType == .typeRegular else { return nil }
        return DocumentRevision(url)
    }

    func load() throws -> WorkspaceState {
        canWrite = false
        committed.removeAll()
        manifestRevision = stamp(file)
        guard let original = manifestRevision else {
            var info = stat()
            guard lstat(file.path, &info) != 0 && errno == ENOENT else { throw CocoaError(.fileReadUnknown) }
            canWrite = true
            return WorkspaceState()
        }
        do {
            guard original.size <= maxManifestBytes else { throw CocoaError(.fileReadTooLarge) }
            let state = try JSONDecoder().decode(WorkspaceState.self, from: Data(contentsOf: file))
            guard state.version == 1, stamp(file) == original else { throw CocoaError(.fileReadCorruptFile) }
            var tokens = Set<UUID>()
            for window in state.windows {
                for tab in window.tabs {
                    guard tokens.insert(tab.token).inserted,
                          tab.path.map({ $0.hasPrefix("/") && !$0.utf8.contains(0) }) ?? true,
                          tab.body.map({ $0.checksum.count == 32 && $0.stamp.size >= 3 }) ?? true,
                          !tab.modified || tab.body != nil else { throw CocoaError(.fileReadCorruptFile) }
                    _ = try DocumentDecoder(restoring: tab.mark, newline: tab.newline)
                    committed[tab.token] = tab.body
                }
            }
            canWrite = true
            return state
        } catch {
            // Never reclaim bodies referenced by a manifest we can't interpret.
            committed.removeAll()
            guard stamp(file) == original else { throw error }
            let backup = file.deletingLastPathComponent().appendingPathComponent("workspace-backup-\(UUID().uuidString).json")
            try FileManager.default.copyItem(at: file, to: backup)
            canWrite = true
            throw error
        }
    }

    // A corrupt or unavailable recovery body must survive the next successful
    // checkpoint, even if the user continues with the on-disk original.
    func preserve(_ token: UUID) { committed.removeValue(forKey: token) }

    private func retire(_ body: WorkspaceBody) {
        let url = bodyURL(body.id)
        guard isDirectory(directory), stamp(url) == body.stamp else { return }
        // Unlike removeItem, unlink cannot remove a replacement directory.
        _ = unlink(url.path)
    }

    private func writePrivateFile(_ url: URL, contents: (FileHandle) throws -> Void) throws -> DocumentRevision {
        let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        let initial = stamp(url)
        do {
            try contents(output)
            try output.synchronize()
            try output.close()
            guard let revision = stamp(url), revision.device == initial?.device, revision.inode == initial?.inode else {
                throw CocoaError(.fileWriteUnknown)
            }
            return revision
        } catch {
            try? output.close()
            if let current = stamp(url), current.device == initial?.device, current.inode == initial?.inode {
                _ = unlink(url.path)
            }
            throw error
        }
    }

    private func writeBody(_ payload: WorkspaceTab.Payload) throws -> WorkspaceBody {
        let id = UUID()
        var hash = SHA256()
        let revision = try writePrivateFile(bodyURL(id)) { output in
            func append(_ bytes: Data) throws {
                try output.write(contentsOf: bytes)
                hash.update(data: bytes)
            }
            try append(Data([0xef, 0xbb, 0xbf]))
            switch payload {
            case .small(let text):
                let bytes = text.utf8
                var start = bytes.startIndex
                while start < bytes.endIndex {
                    let end = bytes.index(start, offsetBy: 256 * 1024, limitedBy: bytes.endIndex) ?? bytes.endIndex
                    try append(Data(bytes[start..<end]))
                    start = end
                }
            case .paged(let snapshot):
                try snapshot.forEachPage(in: 0..<snapshot.length) { try append(Data($0.utf8)) }
            }
        }
        return WorkspaceBody(id: id, checksum: Data(hash.finalize()), stamp: revision)
    }

    // The manifest contains private paths. Stage it with the same permissions
    // as the drafts, and publish it only after all referenced files are synced.
    private func publish(_ state: WorkspaceState) throws {
        let data = try JSONEncoder().encode(state)
        guard data.count <= maxManifestBytes else { throw CocoaError(.fileWriteUnknown) }
        let temporary = file.deletingLastPathComponent().appendingPathComponent(".workspace-\(UUID().uuidString).tmp")
        let staged = try writePrivateFile(temporary) { try $0.write(contentsOf: data) }
        defer { if stamp(temporary) == staged { _ = unlink(temporary.path) } }
        if let expected = manifestRevision {
            guard stamp(file) == expected else { throw CocoaError(.fileWriteFileExists) }
            guard rename(temporary.path, file.path) == 0 else {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
        } else {
            var info = stat()
            guard lstat(file.path, &info) != 0 && errno == ENOENT else { throw CocoaError(.fileWriteFileExists) }
            try FileManager.default.moveItem(at: temporary, to: file)
        }
    }

    func save(_ snapshot: WorkspaceState) throws {
        if !canWrite {
            // A removable volume or blocked profile might now be available.
            // An existing, unreadable session must never be overwritten.
            var info = stat()
            guard manifestRevision == nil, lstat(file.path, &info) != 0 && errno == ENOENT else {
                throw CocoaError(.fileWriteUnknown)
            }
            canWrite = true
        }
        let manager = FileManager.default
        let folder = file.deletingLastPathComponent()
        try manager.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard isDirectory(folder) else { throw CocoaError(.fileWriteUnknown) }
        var state = snapshot
        var next: [UUID: WorkspaceBody] = [:]
        var written: [WorkspaceBody] = []
        do {
            for i in state.windows.indices {
                for j in state.windows[i].tabs.indices {
                    var tab = state.windows[i].tabs[j]
                    if let old = committed[tab.token], isDirectory(directory), stamp(bodyURL(old.id)) == old.stamp {
                        tab.body = old
                    } else if let payload = tab.payload {
                        do {
                            try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
                            guard isDirectory(directory) else { throw CocoaError(.fileWriteUnknown) }
                            let body = try writeBody(payload)
                            written.append(body)
                            tab.body = body
                        } catch {
                            // A secondary copy is optional only while an
                            // unchanged, saved original remains available.
                            guard !tab.modified, let url = tab.url, let revision = tab.revision,
                                  DocumentRevision(url) == revision else { throw error }
                            tab.body = nil
                        }
                    } else if tab.modified {
                        // Never publish a broken reference to a lazy draft.
                        // The common case above needs only its file stamp.
                        guard let body = tab.body, (try? verifyBody(body)) != nil else {
                            throw UnavailableWorkspaceDraft(name:tab.url?.lastPathComponent, position:j+1)
                        }
                    }
                    next[tab.token] = tab.body
                    state.windows[i].tabs[j].body = tab.body
                }
            }
            try publish(state)
        } catch {
            for body in written { retire(body) }
            throw error
        }
        manifestRevision = stamp(file)
        let live = Set(next.values.map(\.id))
        for body in committed.values where !live.contains(body.id) { retire(body) }
        committed = next
    }

    // A failed read may be temporary. Only use the on-disk original in
    // place of a named draft when we have verified actual corruption.
    private struct DamagedBody: Error {}

    private func verifyBody(_ body: WorkspaceBody) throws -> DocumentRevision {
        let url = bodyURL(body.id)
        guard isDirectory(directory), let original = stamp(url) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        guard original.size == body.stamp.size else { throw DamagedBody() }
        let input = try FileHandle(forReadingFrom: url)
        defer { try? input.close() }
        var hash = SHA256()
        while try autoreleasepool(invoking: {
            guard let bytes = try input.read(upToCount: 256 * 1024), !bytes.isEmpty else { return false }
            hash.update(data: bytes)
            return true
        }) {}
        guard stamp(url) == original else { throw CocoaError(.fileReadUnknown) }
        guard Data(hash.finalize()) == body.checksum else { throw DamagedBody() }
        return original
    }

    private func readBody(_ body: WorkspaceBody) throws -> DocumentSource {
        let url = bodyURL(body.id)
        let original = try verifyBody(body)
        let result = try DocumentSource.read(url, requirePaging: true)
        guard stamp(url) == original else { throw CocoaError(.fileReadCorruptFile) }
        return result
    }

    // This path is independent of the writer. Only selected tabs reach it.
    func restore(_ tab: WorkspaceTab) throws -> RestoredDocument {
        func disk(_ file: URL) throws -> DocumentSource {
            let resolved = file.resolvingSymlinksInPath()
            guard stamp(resolved) != nil else { throw CocoaError(.fileReadUnknown) }
            return try DocumentSource.read(resolved, requirePaging: true)
        }
        if !tab.modified {
            guard let file = tab.url else {
                return RestoredDocument(source: .text("", DocumentDecoder(header: Data()), nil), recovered: false, notice: nil)
            }
            if let source = try? disk(file) {
                return RestoredDocument(source: source, recovered: false, notice: nil)
            }
        }
        guard let body = tab.body else { throw CocoaError(.fileReadCorruptFile) }
        let draft: DocumentSource
        do {
            draft = try readBody(body)
        } catch is DamagedBody {
            guard tab.modified, let file = tab.url else { throw CocoaError(.fileReadCorruptFile) }
            return RestoredDocument(source: try disk(file), recovered: false, notice: "workspaceDraftFailed")
        }
        let current = tab.url.flatMap(DocumentRevision.init)
        let message = tab.path != nil && current == nil ? "workspaceRecovered" :
            (current != tab.revision ? "workspaceConflict" : (!tab.modified ? "workspaceRecovered" : nil))
        return RestoredDocument(source: draft, recovered: true, notice: message)
    }
}
