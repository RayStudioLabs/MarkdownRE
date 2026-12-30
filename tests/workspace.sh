#!/bin/bash
# Run after npm run build. Each phase starts a fresh AppKit process.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -f web-dist/index.html ]]; then
    echo "Run npm run build first." >&2
    exit 1
fi
python3 - <<'PY'
from pathlib import Path
from platform import machine
from subprocess import run
from tempfile import TemporaryDirectory

source = Path('macos/main.swift').read_text()
source = source[:source.rindex('let app=NSApplication.shared\n')]
defaults = 'let preferences = UserDefaults.standard'
assert source.count(defaults) == 1
source = source.replace(defaults, '''let testDomain = "MarkdownRE.tests." + UUID().uuidString
let preferences = UserDefaults(suiteName: testDomain)!''')
with TemporaryDirectory(prefix='markdownre-workspace-') as directory:
    work = Path(directory)
    binary = work / 'WorkspaceTests'
    (work / 'main.swift').write_text(source + Path('tests/workspace.swift').read_text())
    run(['swiftc', '-swift-version', '5', '-target', f'{machine()}-apple-macosx13.0',
         'macos/Server.swift', 'macos/DocumentCache.swift', 'macos/Workspace.swift',
         work / 'main.swift', '-o', binary, '-framework', 'AppKit', '-framework', 'WebKit',
         '-framework', 'Network', '-framework', 'UniformTypeIdentifiers'], check=True)
    for phase in ['create', 'restore', 'incoming', 'reopen', 'interrupt', 'close-tab',
                  'empty', 'failure', 'discard', 'opening', 'unavailable']:
        if phase == 'restore':
            # Simulate replacing the application while retaining its support directory.
            binary = binary.rename(work / 'WorkspaceTestsUpdated')
        run([binary, Path('web-dist').resolve(), work, phase], check=True, timeout=100)
PY
