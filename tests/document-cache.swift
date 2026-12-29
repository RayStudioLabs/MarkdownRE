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

// Model the bridge's wire format. Positions count UTF-16 code units, while
// reference strings below are assembled independently of the piece table.
func change(_ cache: DocumentCache, _ append: String, _ pieces: [Int], _ length: Int) -> [String: Any] {
    ["type":"editSource", "sourceId":cache.id, "version":cache.version + 1, "tail":cache.tail,
     "length":length, "pieces":pieces, "append":append]
}

for (encoding, mark) in formats {
    for newline in ["\n", "\r\n", "\r"] {
        func encoded(_ text: String) -> Data {
            mark + text.replacingOccurrences(of: "\n", with: newline).data(using: encoding)!
        }
        let original = "A📝B\n"
        try encoded(original).write(to: input)
        let cache = try DocumentCache(input)
        let previous = cache.snapshot
        let edit = [0,1, 5,4, 1,4]
        let result = "A🙂\nC📝B\n"
        try cache.edit(change(cache, "🙂\nC", edit, result.utf16.count))
        try check(cache.version == 1 && cache.isEdited && cache.tail == 9 && cache.length == 9)
        try check(cache.metadata["pieces"] as? [Int] == edit)
        try check(cache.metadata["version"] as? Int == 1 && cache.metadata["tail"] as? Int == 9)
        try check(cache.materialize() == result && cache.savedText() == original)
        try check(previous.read(start: 0, length: 5) == original)
        try check(cache.read(start: 0, length: 2) == "A")
        try check(cache.snapshot.selection(start: 1, length: 6) == "🙂\nC📝")
        rejected { _ = try cache.snapshot.selection(start: 2, length: 3) }
        rejected { _ = try cache.snapshot.selection(start: 0, length: 2) }
        rejected { _ = try cache.snapshot.selection(start: Int.max, length: 3) }
        rejected { _ = try cache.snapshot.selection(start: 1, length: Int.max) }
        // An unsuccessful save must not mark edits as saved.
        rejected { try cache.save(to: input, replacing: nil) }
        try check(cache.isEdited && cache.savedText() == original && Data(contentsOf: input) == encoded(original))
        try cache.save(to: input, replacing: cache.revision)
        try check(!cache.isEdited && cache.savedText() == result && Data(contentsOf: input) == encoded(result))
        try cache.edit(change(cache, "", [0,5], 5))
        try check(cache.isEdited && cache.materialize() == original)
        try cache.edit(change(cache, "", [0,1, 5,2, 7,2, 1,4], 9))
        try check(!cache.isEdited && cache.materialize() == result && cache.version == 3)
        try cache.edit(change(cache, "", [], 0))
        try check(cache.isEdited && cache.read(start: 0, length: 0) == "")
        try cache.save(to: copy, replacing: DocumentRevision(copy))
        try check(!cache.isEdited && Data(contentsOf: copy) == mark)
    }
}

let format = DocumentDecoder(header: Data())
let draft = try DocumentCache(promoting:"A😀B", savedText:"earlier", id:"first-paste", format:format, revision:nil)
try check(draft.isEdited && draft.savedText() == "earlier" && draft.materialize() == "A😀B")
let base = change(draft, "😀", [0,6], 6)
let invalid: [[String: Any]] = [
    ["sourceId":"another-tab"], ["version":2], ["version":true], ["version":0], ["tail":3],
    ["length":7], ["length":false], ["append":"\r\n"], ["append":NSNull()],
    ["append":NSString(characters:[0x41,0xd800], length:2)],
    ["append":NSString(characters:[0xdc00,0x41], length:2)],
    ["append":String(repeating:"a", count:limit) + "\r"],
    ["pieces":[0,1,2]], ["pieces":[Int.max,1]], ["pieces":[0,Int.max]],
    ["pieces":[0,6,0,0]], ["pieces":[-1,6]], ["pieces":[true,6]], ["pieces":[0.5,6]],
    ["pieces":[0,2], "length":2], ["pieces":[2,1], "length":1], // old surrogate
    ["pieces":[0,5], "length":5], ["pieces":[5,1], "length":1]  // new surrogate
]
for wrong in invalid {
    rejected { try draft.edit(base.merging(wrong) { _, override in override }) }
    try check(draft.version == 0 && draft.tail == 4 && draft.materialize() == "A😀B")
}
// Reject a piece in the unpublished tail left by the multi-page failed append.
rejected { try draft.edit(change(draft, "", [4,1], 1)) }
try draft.edit(base)
rejected { try draft.edit(base) }
try check(draft.isEdited && draft.tail == 6 && draft.materialize() == "A😀B😀")
try draft.edit(change(draft, "", [0,4], 4))
try check(draft.isEdited && draft.savedText() == "earlier")
try draft.save(to: copy, replacing: DocumentRevision(copy))
try check(!draft.isEdited && draft.savedText() == "A😀B")

// Promote an empty document, immediately save a 100k-line paste, then undo
// and redo using only existing offsets. The rocket crosses a write boundary.
let paste = try DocumentCache(promoting:"", savedText:nil, id:"large-paste", format:format, revision:nil)
let units = large.utf16.count
try paste.edit(change(paste, large, [0,units], units))
try check(paste.isEdited && paste.snapshot.selection(start: 0, length: units) == large)
try check(paste.snapshot.selection(start: limit - 4, length: 7) == "aaa🚀中文")
try paste.save(to: copy, replacing: DocumentRevision(copy))
try check(!paste.isEdited && Data(contentsOf: copy) == largeData)
try paste.edit(change(paste, "", [], 0))
try check(paste.isEdited && paste.length == 0 && paste.tail == units)
try paste.edit(change(paste, "", [0,units], units))
try check(!paste.isEdited && paste.version == 3)
let inserted = "尾\n"
let middle = limit + 1
try paste.edit(change(paste, inserted, [0,middle, units,2, middle,units-middle], units+2))
let expected = String(repeating: "a", count: limit-1) + "🚀尾\n" + String(repeating: "中文😀\n", count:100000)
try check(paste.read(start: middle - 2, length: 8) == "🚀尾\n中文😀")
try paste.save(to: copy, replacing: DocumentRevision(copy))
try check(!paste.isEdited && Data(contentsOf: copy) == Data(expected.utf8))

// The input chunk ends between CR and LF. The edited output's first page
// would end between the two halves of the rocket's surrogate pair.
let prefix = String(repeating:"x", count:limit - 1)
func bigEndian(_ raw: String) -> Data {
    Data([0xfe,0xff]) + raw.data(using:.utf16BigEndian)!
}
try bigEndian(prefix + "\r\n😀").write(to: input)
let split = try DocumentCache(input, blockSize:(limit + 1) * 2)
try split.edit(change(split, "🚀\n", [0,limit-1, split.tail,3, limit-1,3], split.length + 3))
try check(split.snapshot.selection(start:limit-1, length:6) == "🚀\n\n😀")
try split.save(to: input, replacing: split.revision)
try check(Data(contentsOf: input) == bigEndian(prefix + "🚀\r\n\r\n😀"))
try check(!fm.contentsOfDirectory(atPath: root.path).contains { $0.hasPrefix("markdownre.") })

// Staging cannot change the version, expose partial text or overwrite a
// held snapshot. A stale cancel and a rejected commit leave retry available.
let stagedCache = try DocumentCache(promoting:"A😀B", savedText:nil, id:"staging", format:format, revision:nil)
let stageRequest: [String: Any] = ["sourceId":"staging", "version":0, "token":7, "offset":0, "text":"😀\n"]
let held = stagedCache.snapshot
try stagedCache.stage(stageRequest)
try check(!stagedCache.isEdited && stagedCache.version == 0 && stagedCache.tail == 4 && stagedCache.materialize() == "A😀B")
let nextChunk = stageRequest.merging(["offset":3] as [String: Any]) { _, new in new }
let wrongChunks: [[String: Any]] = [
    ["sourceId":"other"], ["token":8], ["token":true], ["offset":0], ["offset":4], ["version":1],
    ["text":""], ["text":"\r"], ["text":String(repeating:"x",count:65537)],
    ["text":NSString(characters:[0xdc00], length:1)], ["text":NSString(characters:[0xd800], length:1)]
]
for item in wrongChunks { rejected { try stagedCache.stage(nextChunk.merging(item) { _, new in new }) } }
stagedCache.abort(stageRequest)
try stagedCache.stage(stageRequest.merging(["token":8]) { _, new in new })
stagedCache.abort(stageRequest)
try stagedCache.stage(nextChunk.merging(["token":8, "text":"末"]) { _, new in new })
let publish = change(stagedCache, "", [0,1,4,4,3,1], 6).merging(["staged":8,"stagedLength":4]) { _, new in new }
let invalidManifests: [[String: Any]] = [
    ["staged":7], ["stagedLength":5], ["append":"?"], ["pieces":[4,1], "length":1],
    ["pieces":[5,1], "length":1], ["pieces":[4,5], "length":5]
]
for wrong in invalidManifests {
    rejected { try stagedCache.edit(publish.merging(wrong) { _, new in new }) }
    try check(!stagedCache.isEdited && stagedCache.tail == 4 && stagedCache.materialize() == "A😀B")
}
try stagedCache.edit(publish)
try check(stagedCache.version == 1 && stagedCache.tail == 8 && stagedCache.materialize() == "A😀\n末B")
try check(held.read(start:0, length:4) == "A😀B")
try stagedCache.edit(change(stagedCache, "", [0,4], 4))
try check(!stagedCache.isEdited && stagedCache.materialize() == "A😀B")

// Pasteboard data may contain mixed line endings and UTF-8 sequences cut at
// any byte. File-mode validation above must still reject mixed file endings.
for splitPoint in 0..<8 {
    let head = String(repeating:"x", count:65532-splitPoint)
    let sample = head + "\r\n😀\u{feff}\r文\n" + String(repeating:"中😀\r\n", count:12000)
    let payload = Data(("xx"+sample).utf8).dropFirst(2)
    let clipboard = ClipboardPaste(payload)
    rejected { _ = try clipboard.next(at:1) }
    var expected = ""
    while clipboard.offset < clipboard.count {
        let block = try clipboard.next(at:clipboard.offset)
        try check(block.utf16.count <= 65536 && !block.isEmpty)
        expected += block
    }
    try check(expected.utf8.elementsEqual((head + "\n😀\u{feff}\n文\n" + String(repeating:"中😀\n",count:12000)).utf8))
    rejected { _ = try clipboard.next(at:clipboard.count) }
}
let malformedPaste = ClipboardPaste(Data([0xF0,0x9F,0x98]))
rejected { _ = try malformedPaste.next(at:0) }
