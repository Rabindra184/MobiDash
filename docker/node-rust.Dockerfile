# Xenon Node (the Rust agent, crates/xenon-node) for a Linux host with Android devices on USB.
# iOS devices need a macOS Node (ADR-0006, ADR-0021) and are not served from this image.
#
#   docker build -f docker/node-rust.Dockerfile -t xenon/node .     # BuildKit (buildx) only
#   docker run --privileged -v /dev/bus/usb:/dev/bus/usb -v xenon-node:/var/lib/xenon \
#     -e XENON_HUB_URL=http://hub:4723 -e XENON_ENROLLMENT_TOKEN=... xenon/node
#
# XENON_ENROLLMENT_TOKEN is an organisation's single-use xne_… token or the Hub's shared
# XENON_NODE_TOKEN (enrolls into org_default). Other settings: crates/xenon-node/src/main.rs.
# Appium is not in the image: /wd/hub sessions need it on PATH or at XENON_APPIUM.

# ── Build stage ───────────────────────────────────────────────
# No rust-toolchain file pins a version; this is the toolchain the workspace is tested with.
# The builder runs on the build machine's own architecture and cross-compiles for the target one:
# under emulation the compile is slow, and its C compiler (ring) crashed with SIGSEGV.
FROM --platform=$BUILDPLATFORM rust:1.100-slim-bookworm AS builder

ARG BUILDARCH
ARG TARGETARCH
# The Rust target and C compiler for TARGETARCH, kept in /build-target for the build step. The
# image's own gcc serves a native build; otherwise Debian's cross gcc and target libc.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) triple=x86_64-unknown-linux-gnu; gnu=x86-64-linux-gnu; cc=x86_64-linux-gnu-gcc ;; \
      arm64) triple=aarch64-unknown-linux-gnu; gnu=aarch64-linux-gnu; cc=aarch64-linux-gnu-gcc ;; \
      *) echo "no Node image for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    if [ "$TARGETARCH" = "$BUILDARCH" ]; then \
      cc=gcc; \
    else \
      apt-get update; \
      apt-get install -y --no-install-recommends "gcc-$gnu" "libc6-dev-$TARGETARCH-cross"; \
      rm -rf /var/lib/apt/lists/*; \
      rustup target add "$triple"; \
    fi; \
    printf '%s %s\n' "$triple" "$cc" > /build-target

WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/

# Cache mounts keep the registry and build tree between local builds; the binary is copied out
# because the target directory is not part of the image. A multi-arch build runs this once per
# platform at the same time: each gets caches of its own (a shared registry cache failed v0.4.0's
# image with "File exists" while two builds unpacked one crate).
ARG TARGETPLATFORM
# The release this image is (docker.yml passes the tag), reported by the Node (src/lib.rs VERSION).
ARG XENON_VERSION=
RUN --mount=type=cache,id=xenon-node-cargo-registry-${TARGETPLATFORM},target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=xenon-node-target-${TARGETPLATFORM},target=/src/target,sharing=locked \
    set -eu; \
    read -r triple cc < /build-target; \
    upper=$(printf '%s' "$triple" | tr 'a-z-' 'A-Z_'); \
    lower=$(printf '%s' "$triple" | tr '-' '_'); \
    env "CARGO_TARGET_${upper}_LINKER=$cc" "CC_${lower}=$cc" "XENON_NODE_VERSION=${XENON_VERSION#v}" \
      cargo build --release --locked -p xenon-node --target "$triple"; \
    cp "target/$triple/release/xenon-node" /usr/local/bin/xenon-node

# ── Runtime stage ─────────────────────────────────────────────
FROM debian:bookworm-slim AS runtime

# adb: Android discovery and every device command. ca-certificates: the Node trusts the system
# roots for a wss:// Hub and for artifact uploads (rustls native roots). procps: `ps`, which the
# Node uses to tell a zombie child from a live one.
RUN apt-get update && apt-get install -y --no-install-recommends \
    adb \
    ca-certificates \
    procps \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/local/bin/xenon-node /usr/local/bin/xenon-node

# The Node's identity (credential, key and certificate, ADR-0016) lives beside this state file;
# mount a volume here or every restart enrolls a new Node and needs a new token.
ENV XENON_NODE_STATE=/var/lib/xenon/node.json
RUN mkdir -p /var/lib/xenon && chmod 0700 /var/lib/xenon
VOLUME /var/lib/xenon

# Runs as root: adb needs the USB device nodes passed in from the host.
ENTRYPOINT ["/usr/local/bin/xenon-node"]
