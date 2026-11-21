# ADR-0002: H.264 over WebSocket before WebRTC

Status: accepted, 2026-11-21

## Context

The blueprint specifies WebRTC and a media gateway. The legacy plugin already streams scrcpy
H.264 over a WebSocket and decodes it in the browser with WebCodecs
(`web/src/components/mosaic/WsH264Player.tsx`).

## Decision

Live video is H.264 Annex B over an authenticated WebSocket, decoded with WebCodecs. No media
gateway is built in phases 0 to 4.

## Consequences

- No TURN/STUN or gateway to operate; one fewer service.
- TCP head-of-line blocking raises latency on lossy or long-distance links. Acceptable for
  device labs on a LAN or VPN.
- Capture adapters emit a plain H.264 elementary stream, so a WebRTC sender can be added later
  without changing them.
- Revisit when a customer needs sub-150 ms control over the public internet, or audio.
