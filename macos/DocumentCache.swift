import Foundation
import Darwin

// Decode the same formats for ordinary opens and disk-backed previews. Keep
// partial UTF-8 scalars, UTF-16 surrogate pairs and CRLF together across reads.
struct DocumentDecoder {
    enum Failure: Error { case invalidEncoding, mixedNewlines }
    let encoding: String.Encoding
    let byteOrderMark: Data
    private var ending: String?
    var newline: String { ending ?? "\n" }
    private var pending = Data()

    init(header: Data) {
        if header.starts(with: [0xff, 0xfe]) {
            encoding = .utf16LittleEndian
            byteOrderMark = Data([0xff, 0xfe])
        } else if header.starts(with: [0xfe, 0xff]) {
            encoding = .utf16BigEndian
            byteOrderMark = Data([0xfe, 0xff])
        } else {
            encoding = .utf8
            byteOrderMark = header.starts(with: [0xef, 0xbb, 0xbf]) ? Data([0xef, 0xbb, 0xbf]) : Data()
        }
    }

    private func completeEnd(_ data: Data) -> Int {
        let first = data.startIndex
        var end = data.endIndex
        if encoding == .utf8 {
            guard end > first else { return end }
            var last = end - 1
            while last > first && end - last < 4 && data[last] & 0xc0 == 0x80 { last -= 1 }
            let lead = data[last]
            let width = lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
            if end - last < width { end = last }
            if end > first && data[end - 1] == 13 { end -= 1 }
        } else {
            end -= data.count % 2
            func unit(before i: Int) -> Int {
                let a = Int(data[i - 2]), b = Int(data[i - 1])
                return encoding == .utf16LittleEndian ? a + 256 * b : 256 * a + b
            }
            if end > first && (0xd800...0xdbff).contains(unit(before: end)) { end -= 2 }
            if end > first && unit(before: end) == 13 { end -= 2 }
        }
        return end
    }

    // The caller removes exactly one leading byte-order mark from the file.
    mutating func decode(_ bytes: Data, final: Bool) throws -> String {
        let joined = pending.isEmpty ? bytes : pending + bytes
        let end = final ? joined.endIndex : completeEnd(joined)
        pending = Data(joined[end...])
        let data = joined[..<end]
        guard !data.isEmpty else { return "" }
        guard encoding == .utf8 || data.count.isMultiple(of: 2),
              var text = String(data: data, encoding: encoding) else { throw Failure.invalidEncoding }
        // Foundation may consume a UTF-8 BOM at the start of an arbitrary
        // block. An interior U+FEFF is part of the user's text.
        if encoding == .utf8 && data.starts(with: [0xef, 0xbb, 0xbf]) && text.utf8.count < data.count {
            text = "\u{feff}" + text
        }
        let cr = text.utf8.contains(13), lf = text.utf8.contains(10)
        guard cr || lf else { return text }
        let kind = cr ? (lf ? "\r\n" : "\r") : "\n"
        if let ending = ending, kind != ending { throw Failure.mixedNewlines }
        if cr && lf {
            let other = text.replacingOccurrences(of: "\r\n", with: "")
            if other.utf8.contains(13) || other.utf8.contains(10) { throw Failure.mixedNewlines }
        }
        ending = kind
        return cr ? text.replacingOccurrences(of: kind, with: "\n") : text
    }
}

// Editors can atomically replace a file while preserving its length and
// modification time. Compare identity and change time without rereading it.
struct DocumentRevision: Equatable {
    let device: dev_t, inode: ino_t, size: off_t
    let modifiedSeconds: Int, modifiedNanos: Int, changedSeconds: Int, changedNanos: Int

    init?(_ url: URL) {
        var info = stat()
        guard stat(url.path, &info) == 0 else { return nil }
        device = info.st_dev
        inode = info.st_ino
        size = info.st_size
        modifiedSeconds = info.st_mtimespec.tv_sec
        modifiedNanos = info.st_mtimespec.tv_nsec
        changedSeconds = info.st_ctimespec.tv_sec
        changedNanos = info.st_ctimespec.tv_nsec
    }
}

enum DocumentSource {
    case preview(DocumentCache)
    case text(String, DocumentDecoder, DocumentRevision?)

    static func read(_ file: URL, allowCache: Bool = true) throws -> DocumentSource {
        if allowCache && DocumentCache.eligible(file) {
            do {
                return .preview(try DocumentCache(file))
            } catch let invalid as DocumentDecoder.Failure {
                throw invalid
            } catch {
                // Temporary storage may be unavailable. Use the same validated
                // in-memory path as smaller files and explicit reloads.
            }
        }
        let revision = DocumentRevision(file)
        let bytes = try Data(contentsOf: file, options: .mappedIfSafe)
        var format = DocumentDecoder(header: bytes)
        let text = try format.decode(bytes.dropFirst(format.byteOrderMark.count), final: true)
        guard revision == DocumentRevision(file) else { throw CocoaError(.fileReadUnknown) }
        return .text(text, format, revision)
    }
}

// A per-document, unlinked snapshot. Its UTF-16LE offsets match the editor
// even if another program replaces or truncates the original file.
final class DocumentCache {
    static let minimumBytes = 1024 * 1024
    static let maxRange = 262144
    let id = UUID().uuidString
    let length: Int
    let format: DocumentDecoder
    let revision: DocumentRevision
    private let file: FileHandle

    static func eligible(_ url: URL) -> Bool {
        // URL resource values can retain a stale size after an external rewrite.
        guard let info = try? FileManager.default.attributesOfItem(atPath: url.path) else { return false }
        return info[.type] as? FileAttributeType == .typeRegular &&
            ((info[.size] as? NSNumber)?.intValue ?? 0) >= minimumBytes
    }

    private static func scratchFile() throws -> FileHandle {
        let directory = FileManager.default.temporaryDirectory
        var path = Array(directory.appendingPathComponent("markdownre.XXXXXX").path.utf8CString)
        let fd = mkstemp(&path) // Exclusive, mode 0600. Unlink before writing any document data.
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        guard unlink(path) == 0, fcntl(fd, F_SETFD, FD_CLOEXEC) != -1 else {
            let failure = NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            close(fd)
            throw failure
        }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    init(_ url: URL, blockSize: Int = 256 * 1024) throws {
        guard blockSize > 0 else { throw CocoaError(.fileReadUnknown) }
        guard let original = DocumentRevision(url) else { throw CocoaError(.fileReadUnknown) }
        let source = try FileHandle(forReadingFrom: url)
        defer { try? source.close() }
        let storage = try Self.scratchFile()
        let first = try source.read(upToCount: max(4, blockSize)) ?? Data()
        var decoder = DocumentDecoder(header: first)
        var units = 0, consumed = first.count
        func append(_ bytes: Data, final: Bool = false) throws {
            let text = try decoder.decode(bytes, final: final)
            guard !text.isEmpty else { return }
            guard let encoded = text.data(using: .utf16LittleEndian) else { throw DocumentDecoder.Failure.invalidEncoding }
            try storage.write(contentsOf: encoded)
            units += encoded.count / 2
        }
        try append(first.dropFirst(decoder.byteOrderMark.count))
        var finished = false
        while !finished {
            try autoreleasepool {
                guard let bytes = try source.read(upToCount: blockSize), !bytes.isEmpty else {
                    finished = true
                    return
                }
                consumed += bytes.count
                try append(bytes)
            }
        }
        try append(Data(), final: true)
        guard original.size == consumed, original == DocumentRevision(url) else {
            throw CocoaError(.fileReadUnknown)
        }
        file = storage
        length = units
        format = decoder
        revision = original
    }

    func read(start: Int, length count: Int) throws -> String {
        guard start >= 0, count >= 0, count <= Self.maxRange, count <= length - start else {
            throw CocoaError(.fileReadCorruptFile)
        }
        if start == length { return "" }
        // Probe the first unit even for an empty request at a non-EOF position.
        var data = Data(count: 2 * max(1, count))
        try data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            var offset = 0
            while offset < bytes.count {
                let n = pread(file.fileDescriptor, bytes.baseAddress! + offset, bytes.count - offset, off_t(2 * start + offset))
                if n == -1 && errno == EINTR { continue }
                guard n > 0 else { throw CocoaError(.fileReadUnknown) }
                offset += n
            }
        }
        guard !(0xdc...0xdf).contains(data[1]) else { throw CocoaError(.fileReadCorruptFile) }
        if count == 0 { return "" }
        if (0xd8...0xdb).contains(data[data.count - 1]) { data.removeLast(2) }
        guard let text = String(data: data, encoding: .utf16LittleEndian) else { throw CocoaError(.fileReadCorruptFile) }
        return text
    }

    private func forEachPage(_ operation: (String) throws -> Void) throws {
        var start = 0
        while start < length {
            try autoreleasepool {
                let page = try read(start: start, length: min(Self.maxRange, length - start))
                guard !page.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
                try operation(page)
                start += page.utf16.count
            }
        }
    }

    func materialize() throws -> String {
        var result = ""
        result.reserveCapacity(length)
        try forEachPage { result.append($0) }
        return result
    }

    // Save or Save As from preview without retaining the full file. Prepare
    // the new contents on the destination volume before atomic replacement.
    func save(to destination: URL, replacing original: DocumentRevision?) throws {
        let fm = FileManager.default
        guard original == DocumentRevision(destination) else { throw CocoaError(.fileWriteFileExists) }
        let staging = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destination, create: true)
        defer { try? fm.removeItem(at: staging) }
        let temporary = staging.appendingPathComponent("document")
        guard fm.createFile(atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        let handle = try FileHandle(forWritingTo: temporary)
        do {
            try handle.write(contentsOf: format.byteOrderMark)
            try forEachPage { page in
                let output = format.newline == "\n" ? page : page.replacingOccurrences(of: "\n", with: format.newline)
                guard let data = output.data(using: format.encoding) else { throw CocoaError(.fileWriteInapplicableStringEncoding) }
                try handle.write(contentsOf: data)
            }
            try handle.synchronize()
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }
        if let original = original {
            guard original == DocumentRevision(destination) else { throw CocoaError(.fileWriteFileExists) }
            _ = try fm.replaceItemAt(destination, withItemAt: temporary)
        } else {
            // moveItem also refuses to clobber a destination created during the write.
            try fm.moveItem(at: temporary, to: destination)
        }
    }
}
