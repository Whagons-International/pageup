#!/bin/sh
set -eu
out="${1:-$PWD/bin/cli}"
version="${VERSION:-$(git rev-parse --short HEAD)}"
mkdir -p "$out/downloads"
for os in linux darwin windows; do
  for arch in amd64 arm64; do
    suffix=''
    if [ "$os" = windows ]; then suffix='.exe';fi
    if [ -x "$HOME/.local/bin/build-headroom" ];then
      "$HOME/.local/bin/build-headroom" "$(realpath "$out")"
    fi
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags="-s -w -X main.version=$version" -o "$out/downloads/pageup-$os-$arch$suffix" ./cmd/pageup
  done
done
# Render the same installer templates used by the standalone Go server.
python3 - "$out" <<'PY'
from pathlib import Path
import re,sys
source=Path("internal/server/downloads.go").read_text()
scripts=re.findall(r'script := `(.*?)`\n\s*writer.Header',source,flags=re.S)
assert len(scripts)==2
for script,name in zip(scripts,("install.sh","install.ps1")):
    script=re.sub(r'` \+ (?:shellSingleQuote\(baseURL\)|baseURL) \+ `','https://pageup.whagons.com',script)
    assert 'https://pageup.whagons.com' in script
    (Path(sys.argv[1])/name).write_text(script)
PY
