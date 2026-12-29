// Run by document-changes.test.js with the same payloads as the Electron bridge.
let fixtures = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [[String: Any]]
let buffer = DocumentBuffer()
for fixture in fixtures {
    let source = fixture["source"] as! String
    buffer.reset(to: source)
    precondition(!buffer.isEdited)
    buffer.change(fixture["message"] as! [String: Any])
    if let expected = fixture["expected"] as? String {
        precondition(!buffer.needsResync)
        precondition(buffer.text.utf16.elementsEqual(expected.utf16))
        precondition(buffer.isEdited == !source.utf16.elementsEqual(expected.utf16))
    } else {
        precondition(buffer.needsResync && buffer.isEdited && buffer.text == source)
        // Later deltas must not be interpreted against a stale buffer.
        buffer.change(["beforeLength":4, "length":5, "changes":[["rangeOffset":0, "rangeLength":0, "text":"!"]]])
        precondition(buffer.needsResync && buffer.text == source)
        buffer.change(["text":""])
        precondition(!buffer.needsResync && buffer.isEdited && buffer.text.isEmpty)
    }
    precondition(buffer.savedText == source)
    buffer.change(["text":source])
    precondition(!buffer.isEdited)
}

let note = String(repeating:"中文😀\n", count:100000)
let n = note.utf16.count
buffer.reset(to: "")
buffer.change(["beforeLength":0, "length":n, "changes":[["rangeOffset":0, "rangeLength":0, "text":note]]])
precondition(buffer.text == note && buffer.isEdited && !buffer.needsResync)
buffer.reset(to: buffer.text)
let edit: [String: Any] = ["beforeLength":n, "length":n+1, "changes":[["rangeOffset":n, "rangeLength":0, "text":"末"]]]
let undo: [String: Any] = ["beforeLength":n+1, "length":n, "changes":[["rangeOffset":n, "rangeLength":1, "text":""]]]
buffer.change(edit)
let snapshot = buffer.text
precondition(snapshot == note + "末" && buffer.isEdited)
buffer.change(undo)
precondition(buffer.text == note && !buffer.isEdited && snapshot == note + "末")
buffer.change(edit)
precondition(buffer.text == snapshot && buffer.isEdited)
buffer.reset(to: snapshot)
precondition(buffer.savedText == snapshot && !buffer.isEdited)
