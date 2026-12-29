#!/bin/sh
# Downloads the prebuilt libghostty-vt for macOS into host/vendor and checks its SHA-256.
set -eu
version=1.1.0
base="https://release.files.ghostty.org/libghostty-vt/$version"
file="ghostty-vt-$version.xcframework.zip"
cd "$(dirname "$0")"
mkdir -p vendor
cd vendor
curl -fsSLO "$base/$file"
curl -fsSLO "$base/SHA256SUMS"
grep " .*$file\$" SHA256SUMS | shasum -a 256 -c -
unzip -qo "$file"
