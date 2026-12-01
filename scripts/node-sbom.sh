#!/usr/bin/env bash
# CycloneDX SBOM of the xenon-node binary in one release archive (docs/security-supply-chain.md).
#
#   scripts/node-sbom.sh <platform> <target[,target...]> <out.cdx.json>
#
# A static Rust binary carries no package metadata a scanner could read back, so the SBOM comes
# from the lockfile: cargo-cyclonedx's resolved graph for each Rust target the archive's binary
# is built for (normal dependencies only, no build-time ones), merged into one document when the
# binary is universal (macos-universal: arm64 and x86_64 pull slightly different crates).
# The archive's other contents (the Android agent APKs, XenonCapture.app) are not described.
# Needs cargo-cyclonedx (cargo install cargo-cyclonedx --locked).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
platform="${1:?usage: node-sbom.sh <platform> <targets> <out.cdx.json>}"
targets="${2:?usage: node-sbom.sh <platform> <targets> <out.cdx.json>}"
out="${3:?usage: node-sbom.sh <platform> <targets> <out.cdx.json>}"
version="${XENON_VERSION:-$(git -C "$root" describe --tags --always --dirty 2>/dev/null || echo unknown)}"

stage="$(mktemp -d "${TMPDIR:-/tmp}/xenon-sbom.XXXXXX")"
trap 'rm -rf "$stage"; rm -f "$root"/crates/*/xenon-sbom-*.json' EXIT

parts=()
IFS=',' read -r -a list <<< "$targets"
for t in "${list[@]}"; do
  t="$(echo "$t" | tr -d ' ')"
  # Writes one file per workspace member next to its Cargo.toml; only xenon-node's is kept.
  cargo cyclonedx -q --manifest-path "$root/crates/xenon-node/Cargo.toml" -f json \
    --spec-version 1.6 --target "$t" --no-build-deps --override-filename "xenon-sbom-$t" >&2
  mv "$root/crates/xenon-node/xenon-sbom-$t.json" "$stage/$t.json"
  parts+=("$stage/$t.json")
done

python3 -I - "$out" "$platform" "$version" "$root" "${parts[@]}" <<'EOF'
import json, sys, uuid

out, platform, version, root, *parts = sys.argv[1:]
docs = [json.load(open(p, encoding="utf-8")) for p in parts]
base = docs[0]

def scrub(value):
    # cargo-cyclonedx names local crates by their absolute path; the build machine's checkout
    # location means nothing to a reader, so it is dropped.
    if isinstance(value, str):
        return value.replace("file://" + root, "file://.").replace(root, ".")
    if isinstance(value, list):
        return [scrub(v) for v in value]
    if isinstance(value, dict):
        return {k: scrub(v) for k, v in value.items()}
    return value

components, deps = {}, {}
for d in docs:
    for c in d.get("components", []):
        components.setdefault(c["bom-ref"], c)
    for dep in d.get("dependencies", []):
        merged = deps.setdefault(dep["ref"], set())
        merged.update(dep.get("dependsOn", []))

base["serialNumber"] = f"urn:uuid:{uuid.uuid4()}"
base["components"] = sorted(components.values(), key=lambda c: (c["name"], c.get("version", "")))
base["dependencies"] = [
    {"ref": ref, "dependsOn": sorted(on)} for ref, on in sorted(deps.items())
]
meta = base.setdefault("metadata", {})
meta["component"]["version"] = version.lstrip("v")
# cargo-cyclonedx names one target triple; the merged document covers all of them, below.
props = [p for p in meta.get("properties", []) if p.get("name") != "cdx:rustc:sbom:target:triple"]
meta["properties"] = props
props.append({"name": "xenon:archive", "value": f"xenon-node-{platform}.tar.gz"})
props.append({"name": "xenon:rust-targets", "value": ",".join(
    p.rsplit("/", 1)[-1][: -len(".json")] for p in parts)})
json.dump(scrub(base), open(out, "w", encoding="utf-8"), indent=2)
print(f"{out}: {len(components)} components", file=sys.stderr)
EOF
