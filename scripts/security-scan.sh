#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Pin the exact release artifacts for Ubuntu CI and local Apple silicon checks.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
download() {
  local release="$1" asset="$2" digest="$3"
  curl --proto '=https' -fsSL --retry 3 --retry-all-errors \
    --user-agent 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' \
    "https://github.com/$release/$asset" -o "$work/$asset"
  echo "$digest  $work/$asset" | shasum -a 256 -c -
}

case "$(uname -sm)" in
  'Linux x86_64')
    zizmor_asset=zizmor-x86_64-unknown-linux-gnu.tar.gz
    zizmor_sha=3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43
    osv_asset=osv-scanner_linux_amd64
    osv_sha=fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8
    ;;
  'Darwin arm64')
    zizmor_asset=zizmor-aarch64-apple-darwin.tar.gz
    zizmor_sha=68516d45723aac36e9c87c47d56e8418009fcb919c6ceb44514d85b9d0c1c011
    osv_asset=osv-scanner_darwin_arm64
    osv_sha=b22c02877a811c8f78956e8643efa554932b7378f590d13f8e97d4e9448a29f3
    ;;
  *) echo 'Use Linux x64 or macOS arm64 for the pinned scans.' >&2; exit 2 ;;
esac

case "${1:-}" in
  zizmor)
    download zizmorcore/zizmor/releases/download/v1.33.1 "$zizmor_asset" "$zizmor_sha"
    tar -xzf "$work/$zizmor_asset" -C "$work" zizmor
    "$work/zizmor" --offline --strict-collection --persona auditor --min-severity medium .github
    ;;
  osv)
    download google/osv-scanner/releases/download/v2.7.1 "$osv_asset" "$osv_sha"
    chmod +x "$work/$osv_asset"
    status=0
    "$work/$osv_asset" scan source --format json --output-file "$work/osv.json" \
      --lockfile package-lock.json --lockfile scripts/installers/requirements.txt || status=$?
    # The gate applies scripts/advisory-exceptions.json and rejects any status but 0 and 1.
    node scripts/audit-gate.mjs osv "$work/osv.json" "$status"
    ;;
  *) echo 'Usage: bash scripts/security-scan.sh zizmor|osv' >&2; exit 2 ;;
esac
