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

    // Recovery bodies are always UTF-8 with LF. The original file may use a
    // different encoding or have lost its last newline during an edit.
    init(restoring mark: Data, newline: String) throws {
        self.init(header: mark)
        guard byteOrderMark == mark, ["\n", "\r", "\r\n"].contains(newline) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        ending = newline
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
    mutating func decode(_ bytes: Data, final: Bool, clipboard: Bool = false) throws -> String {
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
        // A clipboard selection may legitimately mix line endings. Files
        // still need one unambiguous format for a byte-preserving save.
        if clipboard {
            return cr ? text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n") : text
        }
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

// A user-initiated paste owns one immutable UTF-8 pasteboard value. The
// renderer only receives the normalized block already written to the cache.
final class ClipboardPaste {
    let id = UUID().uuidString
    private let bytes: Data
    private var decoder = DocumentDecoder(header: Data())
    private(set) var offset = 0
    var count: Int { bytes.count }

    init(_ bytes: Data) { self.bytes = bytes }

    func next(at start: Int) throws -> String {
        guard start == offset, offset < count else { throw CocoaError(.fileReadCorruptFile) }
        // Allow for an incomplete UTF-8 scalar and CR held by the decoder.
        let stop = min(count, offset + 65536 - 4)
        let range = (bytes.startIndex + offset)..<(bytes.startIndex + stop)
        let text = try decoder.decode(bytes[range], final:stop == count, clipboard:true)
        offset = stop
        return text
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

extension DocumentRevision: Codable {}

enum DocumentSource {
    case preview(DocumentCache)
    case text(String, DocumentDecoder, DocumentRevision?)

    static func read(_ file: URL, allowCache: Bool = true, requirePaging: Bool = false) throws -> DocumentSource {
        if allowCache && DocumentCache.eligible(file) {
            do {
                return .preview(try DocumentCache(file))
            } catch let invalid as DocumentDecoder.Failure {
                throw invalid
            } catch {
                if requirePaging { throw error }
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

// All physical offsets are UTF-16 units in an anonymous append-only file.
// A read captures one immutable piece table before leaving the main queue.
// Later edits append bytes and publish a new table without invalidating it.
final class DocumentCache {
    static let minimumBytes = 1024 * 1024
    static let maxRange = 262144
    private static let maxInteger = 9_007_199_254_740_991 // Number.MAX_SAFE_INTEGER
    let id: String
    let format: DocumentDecoder
    let revision: DocumentRevision?
    private(set) var version = 0
    private(set) var tail: Int
    private(set) var snapshot: Snapshot
    private var saved: Snapshot
    private var staged: (token: Int, length: Int)?
    var length: Int { snapshot.length }
    var isEdited: Bool { snapshot.file !== saved.file || snapshot.pieces != saved.pieces }
    var metadata: [String: Any] {
        var result: [String: Any] = ["id":id, "length":length]
        if version != 0 {
            result["version"] = version
            result["tail"] = tail
            result["pieces"] = snapshot.pieces.flatMap { [$0.start, $0.count] }
        }
        return result
    }

    fileprivate struct Piece: Equatable {
        let start: Int, logical: Int
        var count: Int
    }

    struct Snapshot {
        fileprivate let file: FileHandle
        fileprivate let pieces: [Piece]
        let length: Int

        fileprivate init(file: FileHandle, length: Int, pieces: [Piece]? = nil) {
            self.file = file
            self.length = length
            self.pieces = pieces ?? (length == 0 ? [] : [Piece(start:0, logical:0, count:length)])
        }

        func read(start: Int, length count: Int) throws -> String {
            guard start >= 0, start <= length, count >= 0, count <= DocumentCache.maxRange, count <= length - start else {
                throw CocoaError(.fileReadCorruptFile)
            }
            if start == length { return "" }
            var lo = 0, hi = pieces.count
            while lo + 1 < hi {
                let mid = (lo + hi) / 2
                if pieces[mid].logical <= start { lo = mid } else { hi = mid }
            }
            // Probe the first unit even for an empty request at a non-EOF position.
            let units = max(1, count)
            var data = Data(count: units * 2)
            try data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
                var copied = 0
                while copied < units {
                    let piece = pieces[lo]
                    let skip = start + copied - piece.logical
                    let amount = min(units - copied, piece.count - skip)
                    try DocumentCache.readExactly(file, into: bytes.baseAddress! + copied * 2,
                                                  bytes: amount * 2, offset: (piece.start + skip) * 2)
                    copied += amount
                    lo += 1
                }
            }
            guard !(0xdc...0xdf).contains(data[1]) else { throw CocoaError(.fileReadCorruptFile) }
            if count == 0 { return "" }
            if (0xd8...0xdb).contains(data[data.count - 1]) { data.removeLast(2) }
            guard let text = String(data: data, encoding: .utf16LittleEndian) else { throw CocoaError(.fileReadCorruptFile) }
            return text
        }

        func forEachPage(in range: Range<Int>, _ operation: (String) throws -> Void) throws {
            var start = range.lowerBound
            while start < range.upperBound {
                try autoreleasepool {
                    let page = try read(start: start, length: min(DocumentCache.maxRange, range.upperBound - start))
                    guard !page.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
                    try operation(page)
                    start += page.utf16.count
                }
            }
        }

        func selection(start: Int, length count: Int) throws -> String {
            guard start >= 0, start <= length, count >= 0, count <= length - start else {
                throw CocoaError(.fileReadCorruptFile)
            }
            var result = ""
            try forEachPage(in: start..<(start + count)) { result.append($0) }
            return result
        }
    }

    private static func readExactly(_ file: FileHandle, into bytes: UnsafeMutableRawPointer, bytes count: Int, offset: Int) throws {
        var copied = 0
        while copied < count {
            let n = pread(file.fileDescriptor, bytes + copied, count - copied, off_t(offset + copied))
            if n == -1 && errno == EINTR { continue }
            guard n > 0 else { throw CocoaError(.fileReadUnknown) }
            copied += n
        }
    }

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
        id = UUID().uuidString
        tail = units
        snapshot = Snapshot(file: storage, length: units)
        saved = snapshot
        format = decoder
        revision = original
    }

    // Preserve the pre-paste document for undo. If it already contained
    // changes, its saved baseline cannot share the new draft's offsets.
    init(promoting text: String, savedText: String?, id: String, format: DocumentDecoder, revision: DocumentRevision?) throws {
        func store(_ value: NSString) throws -> Snapshot {
            let file = try Self.scratchFile()
            try Self.append(value, to: file, at: 0)
            return Snapshot(file: file, length: value.length)
        }
        self.id = id
        self.format = format
        self.revision = revision
        snapshot = try store(text as NSString)
        tail = snapshot.length
        if let savedText = savedText { saved = try store(savedText as NSString) }
        else { saved = snapshot }
    }

    // WKScriptMessage strings arrive as NSString. Copy at most one UTF-16
    // page at a time, including for very large paste and replace operations.
    private static func append(_ text: NSString, to file: FileHandle, at start: Int) throws {
        guard text.length > 0 else { return }
        var buffer = [UInt16](repeating: 0, count: min(maxRange, text.length))
        var offset = 0, high = false
        while offset < text.length {
            let units = min(buffer.count, text.length - offset)
            text.getCharacters(&buffer, range: NSRange(location: offset, length: units))
            for i in 0..<units {
                let unit = buffer[i]
                guard unit != 13, (0xdc00...0xdfff).contains(unit) == high else { throw DocumentDecoder.Failure.invalidEncoding }
                high = (0xd800...0xdbff).contains(unit)
            }
            // macOS targets are little-endian. Positional writes also allow
            // a failed append to be retried at the last published tail.
            try buffer.withUnsafeBytes { bytes in
                var written = 0
                while written < units * 2 {
                    let n = pwrite(file.fileDescriptor, bytes.baseAddress! + written, units * 2 - written,
                                   off_t((start + offset) * 2 + written))
                    if n == -1 && errno == EINTR { continue }
                    guard n > 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
                    written += n
                }
            }
            offset += units
        }
        if high { throw DocumentDecoder.Failure.invalidEncoding }
    }

    static func integer(_ value: Any?) -> Int? {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
              let unit = n as? Int, unit >= 0, unit <= maxInteger else { return nil }
        return unit
    }

    // This suffix belongs to a single edit. The public tail, piece table,
    // saved snapshot and version remain unchanged until its final manifest.
    func stage(_ message: [String: Any]) throws {
        guard message["sourceId"] as? String == id, Self.integer(message["version"]) == version,
              let token = Self.integer(message["token"]), token > 0,
              staged == nil || staged?.token == token, let offset = Self.integer(message["offset"]),
              offset == (staged?.length ?? 0), let text = message["text"] as? NSString,
              text.length > 0, text.length <= 65536, text.length <= Self.maxInteger - tail - offset
        else { throw CocoaError(.fileReadCorruptFile) }
        staged = (token, offset)
        try Self.append(text, to: snapshot.file, at: tail + offset)
        staged = (token, offset + text.length)
    }

    func abort(_ message: [String: Any]) {
        guard message["sourceId"] as? String == id, let current = staged,
              Self.integer(message["token"]) == current.token else { return }
        staged = nil
        _ = ftruncate(snapshot.file.fileDescriptor, off_t(tail * 2))
    }

    func edit(_ message: [String: Any]) throws {
        guard message["sourceId"] as? String == id, Self.integer(message["version"]) == version + 1,
              Self.integer(message["tail"]) == tail, let length = Self.integer(message["length"]),
              let text = message["append"] as? NSString, text.length <= Self.maxInteger - tail,
              let ranges = message["pieces"] as? [NSNumber], ranges.count.isMultiple(of: 2) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        if let current = staged {
            guard text.length == 0, current.length > 0, Self.integer(message["staged"]) == current.token,
                  Self.integer(message["stagedLength"]) == current.length else { throw CocoaError(.fileReadCorruptFile) }
        } else if message["staged"] != nil || message["stagedLength"] != nil {
            throw CocoaError(.fileReadCorruptFile)
        }
        let end = tail + (staged?.length ?? text.length)
        var pieces: [Piece] = []
        var total = 0
        // Existing boundaries have already passed validation. Only a cut at
        // a new position requires a one-byte probe into the UTF-16LE file.
        var boundaries: Set<Int> = [0, tail, end]
        for piece in snapshot.pieces {
            boundaries.insert(piece.start)
            boundaries.insert(piece.start + piece.count)
        }
        let file = snapshot.file
        func checkBoundary(_ position: Int) throws {
            guard boundaries.insert(position).inserted else { return }
            var highByte: UInt8 = 0
            try Self.readExactly(file, into: &highByte, bytes: 1, offset: position * 2 + 1)
            if (0xdc...0xdf).contains(highByte) { throw CocoaError(.fileReadCorruptFile) }
        }
        do {
            try Self.append(text, to: file, at: tail)
            for i in stride(from: 0, to: ranges.count, by: 2) {
                guard let start = Self.integer(ranges[i]), let count = Self.integer(ranges[i + 1]),
                      count > 0, count <= end - start, count <= length - total else { throw CocoaError(.fileReadCorruptFile) }
                try checkBoundary(start)
                try checkBoundary(start + count)
                if let last = pieces.last, last.start + last.count == start {
                    pieces[pieces.count - 1].count += count
                } else {
                    pieces.append(Piece(start: start, logical: total, count: count))
                }
                total += count
            }
            guard total == length else { throw CocoaError(.fileReadCorruptFile) }
        } catch {
            if staged == nil && end != tail { _ = ftruncate(file.fileDescriptor, off_t(tail * 2)) }
            throw error
        }
        snapshot = Snapshot(file: file, length: length, pieces: pieces)
        tail = end
        staged = nil
        version += 1
    }

    func read(start: Int, length: Int) throws -> String { try snapshot.read(start: start, length: length) }
    func materialize() throws -> String { try snapshot.selection(start: 0, length: length) }
    func savedText() throws -> String { try saved.selection(start: 0, length: saved.length) }

    // Stream the logical document to the destination volume, then atomically
    // replace the original. Advance the saved baseline only on success.
    func save(to destination: URL, replacing original: DocumentRevision?, using outputFormat: DocumentDecoder? = nil) throws {
        let fm = FileManager.default
        let current = snapshot
        let format = outputFormat ?? self.format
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
            try current.forEachPage(in: 0..<current.length) { page in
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
        saved = current
    }
}
