#!/bin/bash
# Run after npm run build. Only the synthetic document in the temporary folder is edited.
set -euo pipefail
cd "$(dirname "$0")/.."
# Refuse to feed the pre-paging build the full stress fixture.
if ! grep -q 'id="large-document"' web-dist/index.html; then
    echo "Run npm run build first." >&2
    exit 1
fi
python3 - <<'PY'
from pathlib import Path
from platform import machine
from subprocess import run
from tempfile import TemporaryDirectory

source = Path('macos/main.swift').read_text()
entry = 'let app=NSApplication.shared\n'
with TemporaryDirectory(prefix='markdownre-long-') as directory:
    work = Path(directory)
    (work / 'main.swift').write_text(source[:source.rindex(entry)] + Path('tests/long-document.swift').read_text())
    run(['swiftc', '-swift-version', '5', '-target', f'{machine()}-apple-macosx13.0',
         'macos/Server.swift', 'macos/DocumentCache.swift', 'macos/Workspace.swift', work / 'main.swift', '-o', work / 'LongDocument',
         '-framework', 'AppKit', '-framework', 'WebKit', '-framework', 'Network',
         '-framework', 'UniformTypeIdentifiers'], check=True)
    run([work / 'LongDocument', Path('web-dist').resolve(), work / 'fixture.md'], check=True, timeout=120)
PY
