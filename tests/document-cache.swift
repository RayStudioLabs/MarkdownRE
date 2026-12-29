// Foundation only, with a dedicated temporary working directory supplied by the test.
let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let input = root.appendingPathComponent("example.md")
let copy = root.appendingPathComponent("copy.md")

func check(_ value: @autoclosure () throws -> Bool, line: Int = #line) throws {
    guard try value() else { fatalError("Document cache assertion failed on line \(line)") }
}

func rejected(_ operation: () throws -> Void, line: Int = #line) {
    do { try operation(); fatalError("Accepted invalid input on line \(line)") } catch {}
}

let formats: [(String.Encoding, Data)] = [
    (.utf8, Data()), (.utf8, Data([0xef,0xbb,0xbf])),
    (.utf16LittleEndian, Data([0xff,0xfe])), (.utf16BigEndian, Data([0xfe,0xff]))
]
for (encoding, mark) in formats {
    for newline in ["\n", "\r\n", "\r"] {
        let text = "a😀b\u{feff}\n第一行\n👩‍💻\ne\u{301}\n"
        let raw = mark + text.replacingOccurrences(of: "\n", with: newline).data(using: encoding)!
        try raw.write(to: input)
        for size in 4...15 {
            let cache = try DocumentCache(input, blockSize: size)
            try check(cache.format.encoding == encoding && cache.format.byteOrderMark == mark && cache.format.newline == newline)
            try check(cache.length == text.utf16.count)
            try check(cache.materialize().utf16.elementsEqual(text.utf16))
            try check(cache.read(start: 0, length: 2) == "a")
            try check(cache.read(start: 1, length: 1) == "")
            try check(cache.read(start: 1, length: 2) == "😀")
            try check(cache.read(start: cache.length, length: 0).isEmpty)
            for (start, count) in [(-1,1), (1,-1), (2,1), (2,0), (cache.length,1), (Int.max,1), (0,Int.max)] {
                rejected { _ = try cache.read(start: start, length: count) }
            }
        }
        let cache = try DocumentCache(input)
        try cache.save(to: copy, replacing: DocumentRevision(copy))
        try check(Data(contentsOf: copy) == raw)
        try Data("replaced".utf8).write(to: input)
        try check(cache.materialize().utf16.elementsEqual(text.utf16))
        rejected { try cache.save(to: input, replacing: cache.revision) }
        try check(Data(contentsOf: input) == Data("replaced".utf8))
        try cache.save(to: input, replacing: DocumentRevision(input))
        try check(Data(contentsOf: input) == raw)
    }
}
for invalid in [
    Data([0xe2,0x82]), Data([0xf0,0x90,0x80,0xff]), Data([0xff,0xfe,0x41]),
    Data([0xff,0xfe,0x00,0xd8]), Data([0xfe,0xff,0xdc,0x00]),
    Data("first\r\nsecond\n".utf8), Data("a\nb\nlast\r".utf8), Data("one\rtwo\r\n".utf8)
] {
    try invalid.write(to: input)
    rejected { _ = try DocumentCache(input, blockSize: 4) }
    rejected { _ = try DocumentSource.read(input, allowCache: false) }
}

let limit = DocumentCache.maxRange
try Data(repeating: 65, count: DocumentCache.minimumBytes - 1).write(to: input)
try check(!DocumentCache.eligible(input))
try Data(repeating: 65, count: DocumentCache.minimumBytes).write(to: input)
try check(DocumentCache.eligible(input))
let large = String(repeating: "a", count: limit - 1) + "🚀" + String(repeating: "中文😀\n", count: 100000)
let largeData = Data(large.utf8)
try largeData.write(to: input)
guard case .preview(let cached) = try DocumentSource.read(input) else { fatalError("Expected a disk-backed preview") }
try check(cached.read(start: 0, length: limit).utf16.count == limit - 1)
rejected { _ = try cached.read(start: 0, length: limit + 1) }
try check(cached.read(start: limit - 1, length: 2) == "🚀")
try check(cached.materialize() == large)
guard case .text(let reloaded, _, _) = try DocumentSource.read(input, allowCache: false) else {
    fatalError("Explicit reload must return the complete source")
}
try check(reloaded == large)
try cached.save(to: copy, replacing: DocumentRevision(copy))
try check(Data(contentsOf: copy) == largeData)
// A replacement may preserve both the original mtime and file length.
let fm = FileManager.default
let date = try fm.attributesOfItem(atPath: input.path)[.modificationDate] as! Date
let external = Data(repeating: 66, count: largeData.count)
try external.write(to: input, options: .atomic)
try fm.setAttributes([.modificationDate:date], ofItemAtPath:input.path)
try check(DocumentRevision(input) != cached.revision)
rejected { try cached.save(to: input, replacing: cached.revision) }
try check(Data(contentsOf: input) == external)
try fm.removeItem(at: input)
rejected { try cached.save(to: input, replacing: cached.revision) }
try check(!fm.fileExists(atPath: input.path))
try Data("reload".utf8).write(to: input)
guard case .text("reload", _, _) = try DocumentSource.read(input) else { fatalError("Expected normal reload") }
try check(cached.read(start: limit - 1, length: 2) == "🚀")
try check(!FileManager.default.contentsOfDirectory(atPath: root.path).contains { $0.hasPrefix("markdownre.") })
