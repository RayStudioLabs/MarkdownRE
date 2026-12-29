#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build/lifecycle-test
python3 - <<'PY'
from pathlib import Path
source = Path('macos/main.swift').read_text()
entry = 'let app=NSApplication.shared\n'
assert entry in source
Path('build/lifecycle-test/main.swift').write_text(source[:source.rindex(entry)] + Path('tests/window-lifecycle.swift').read_text())
PY
swiftc -swift-version 5 -target "$(uname -m)-apple-macosx13.0" macos/Server.swift macos/DocumentCache.swift build/lifecycle-test/main.swift -o build/lifecycle-test/WindowLifecycle -framework AppKit -framework WebKit -framework Network -framework UniformTypeIdentifiers -framework PDFKit -framework Vision
build/lifecycle-test/WindowLifecycle "$PWD/web-dist"
# Cross-check the actual text stream with an independent PDF reader when installed.
if command -v pdftotext >/dev/null; then
    python3 - <<'PY'
import subprocess
for file, prefix, count in [('batches','BatchItem',500), ('lines','DenseItem',600), ('wrapped','FlowItem',900)]:
    text = subprocess.check_output(['pdftotext','-layout',f'build/lifecycle-test/print-{file}.pdf','-'],text=True)
    assert text.split() == [f'{prefix}{i:04d}' for i in range(1,count+1)], f"Out-of-order or duplicate {prefix} text"
    print(f"PASS pdftotext verified {count} ordered {file} markers")
PY
fi
