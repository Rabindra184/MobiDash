# Xenon Node (the Rust agent, crates/xenon-node) for a Linux host with Android devices on USB.
# iOS devices need a macOS Node (ADR-0006, ADR-0021) and are not served from this image.
#
#   docker build -f docker/node-rust.Dockerfile -t xenon/node .
#   docker run --privileged -v /dev/bus/usb:/dev/bus/usb -v xenon-node:/var/lib/xenon \
#     -e XENON_HUB_URL=http://hub:4723 -e XENON_ENROLLMENT_TOKEN=... xenon/node
#
# XENON_ENROLLMENT_TOKEN is an organisation's single-use xne_… token or the Hub's shared
# XENON_NODE_TOKEN (enrolls into org_default). Other settings: crates/xenon-node/src/main.rs.
# Appium is not in the image: /wd/hub sessions need it on PATH or at XENON_APPIUM.

# ── Build stage ───────────────────────────────────────────────
# No rust-toolchain file pins a version; this is the toolchain the workspace is tested with.
FROM rust:1.100-slim-bookworm AS builder

WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/

# Cache mounts keep the registry and build tree between local builds; the binary is copied out
# because the target directory is not part of the image. A multi-arch build runs this once per
# platform at the same time: each gets caches of its own (a shared registry cache failed v0.4.0's
# image with "File exists" while two builds unpacked one crate, and a shared target directory
# would mix two architectures' objects).
ARG TARGETPLATFORM
RUN --mount=type=cache,id=xenon-node-cargo-registry-${TARGETPLATFORM},target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=xenon-node-target-${TARGETPLATFORM},target=/src/target,sharing=locked \
    cargo build --release --locked -p xenon-node \
 && cp target/release/xenon-node /usr/local/bin/xenon-node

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
