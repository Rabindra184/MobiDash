#!/usr/bin/env bash
# Builds the Xenon iOS agent (ADR-0009, docs/spec/automation-runtime.md) and prints its .xctestrun
# path for XENON_IOS_AGENT_XCTESTRUN. Needs Xcode and XcodeGen (brew install xcodegen).
#
# Settings (environment):
#   XENON_AGENT_BUNDLE_ID   default dev.xenon.InputAgent: the agent replaces the input runner, so it
#                           reuses that App ID instead of registering new ones.
#   XENON_DEVELOPMENT_TEAM  Apple team id (required unless already in your Xcode defaults).
#   XENON_IOS_DESTINATION   default generic/platform=iOS.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$here/build"
export XENON_AGENT_BUNDLE_ID="${XENON_AGENT_BUNDLE_ID:-dev.xenon.InputAgent}"
export XENON_DEVELOPMENT_TEAM="${XENON_DEVELOPMENT_TEAM:-}"
destination="${XENON_IOS_DESTINATION:-generic/platform=iOS}"

mkdir -p "$work"
xcodegen generate --quiet --spec "$here/project.yml" --project "$work" --project-root "$here"
xcodebuild build-for-testing \
  -project "$work/XenonAgent.xcodeproj" \
  -scheme XenonAgent \
  -destination "$destination" \
  -derivedDataPath "$work/derived" \
  -allowProvisioningUpdates \
  > "$work/build.log" 2>&1 || { tail -30 "$work/build.log" >&2; echo "error: build failed, see $work/build.log" >&2; exit 1; }
ls -t "$work"/derived/Build/Products/*.xctestrun | head -1
