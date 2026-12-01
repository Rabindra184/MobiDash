#!/usr/bin/env bash
# Installs one Trivy release on a Linux x86_64 CI runner, checked against a pinned SHA-256
# (docs/security-supply-chain.md). A binary from the release, not a third-party action, so the
# only thing trusted is the checksum in the workflow.
#
#   scripts/install-trivy.sh <version> <sha256 of trivy_<version>_Linux-64bit.tar.gz>
set -euo pipefail
version="${1:?usage: install-trivy.sh <version> <sha256>}"
sha="${2:?usage: install-trivy.sh <version> <sha256>}"
tarball="trivy_${version}_Linux-64bit.tar.gz"

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
curl -fsSL --retry 3 -o "$dir/$tarball" \
  "https://github.com/aquasecurity/trivy/releases/download/v${version}/${tarball}"
echo "$sha  $dir/$tarball" | sha256sum -c -
tar -xzf "$dir/$tarball" -C "$dir" trivy
sudo install -m 0755 "$dir/trivy" /usr/local/bin/trivy
trivy --version
