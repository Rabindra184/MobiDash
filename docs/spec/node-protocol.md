# Node protocol (v1)

How Hub and Node talk. Source of truth: `proto/node-v1/protocol.schema.json`. TypeScript types are
generated (`packages/core/src/protocol/v1.generated.ts`); Rust types live in `crates/xenon-proto`;
both are tested against `proto/node-v1/fixtures/`. Decision record: ADR-0003.

## Channels

Every channel is a WebSocket the **Node opens** to the Hub.

| Path                         | Purpose                                                          | Auth                                                    |
| ---------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------- |
| `/ws/nodes`                  | control: hello, inventory, heartbeats, commands                  | `node.hello` (enrollment token or node id + credential) |
| `/ws/nodes/media/:streamId`  | one per stream: H.264 frames out, input in                       | headers `x-xenon-node-id`, `x-xenon-node-credential`    |
| `/ws/nodes/tunnel/:tunnelId` | one per automation session: WebDriver requests in, responses out | same headers                                            |

The Hub accepts a media or tunnel connection only for an id it issued, to the Node it issued it to.

## Envelope (control channel)

```json
{ "protocol_version": 1, "seq": 0, "type": "command", "payload": { … } }
```

- `protocol_version`: a receiver refuses other versions with `unsupported_version`.
- `seq`: per connection and direction, from 0, increasing; the Hub drops a frame whose `seq` is not
  above the last one (replays).
- Unknown properties are ignored, so new optional fields are compatible.

## Messages

| Type             | Direction       | Payload                                                                                                             |
| ---------------- | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `node.hello`     | N→H, first      | `name`, `agent_version`, `host_platform`, `supported_commands?`, and `enrollment_token` or `node_id` + `credential` |
| `hub.welcome`    | H→N             | `node_id`, `credential` (only on enrollment), `heartbeat_interval_ms`, `dead_after_ms`                              |
| `hub.error`      | H→N, then close | `code`: `unauthorized`, `unsupported_version`, `invalid_message`, `hello_required`                                  |
| `node.inventory` | N→H             | `devices[]`: `udid`, `platform`, `os_version`, `model?`, `name?`, `device_type?`, `ready` — a **full snapshot**     |
| `node.heartbeat` | N→H             | `{}`                                                                                                                |
| `command`        | H→N             | `command_id`, `command_type`, `device_udid`, `fencing_token` (decimal string), `deadline` (RFC 3339), `params`      |
| `command.ack`    | N→H             | `command_id`, `accepted`, `reason?`                                                                                 |
| `command.result` | N→H             | `command_id`, `status` `ok`/`error`, `result?`, `error?{code,message}`                                              |

## Commands

| `command_type`     | Params                                                             | Fencing                                                |
| ------------------ | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `lease.grant`      | `lease_id`, `owner_type`, `owner_id`, `expires_at`, `capabilities` | token must be ≥ newest; becomes newest and current     |
| `lease.end`        | `lease_id`, `reason`                                               | token must be ≥ newest; clears current if equal        |
| `stream.open`      | `stream_id`, `max_size`                                            | not fenced (token `"0"`); viewing is not ownership     |
| `stream.close`     | `stream_id`                                                        | not fenced                                             |
| `automation.start` | `tunnel_id`, `platform`                                            | token must equal the device's **current** lease        |
| `automation.stop`  | `tunnel_id`                                                        | not fenced                                             |
| `device.cleanup`   | `lease_id`, `reason` (ADR-0013)                                    | token must be ≥ newest; becomes newest; clears current |

## Node rules (every Node implementation must)

1. **Ack fast.** Decide and send `command.ack` immediately; send `command.result` when done.
2. **Refuse** with a reason: `stale_fencing_token`, `deadline_passed`, `invalid_deadline`,
   `unknown_device` (grant / stream / automation / cleanup on a device that is not attached and ready),
   `lease_not_current` (automation), `node_storage_error`.
3. **Persist the newest token** per device before acknowledging a lease command, so a restart cannot
   accept a superseded lease.
4. **Run a `command_id` once.** A repeated id gets the stored ack and result again (last 1000 kept).
5. **Inventory is a snapshot.** Send it after `hub.welcome` and whenever it changes; a device missing
   from a snapshot is disconnected.
6. **Heartbeat** every `heartbeat_interval_ms`; the Hub drops a Node silent for `dead_after_ms`.
7. **Reconnect** forever with jittered exponential backoff (0.5 s → 30 s). Stop all streams and
   Appium sessions when the control connection drops: the Hub has forgotten them.
8. **Input fencing.** Apply a media `input` only when its `fencing_token` is the device's current
   lease token.
9. **Cleanup** (`device.cleanup`) stops the device's Appium sessions, uninstalls apps installed
   since the device's baseline, clears the data of the rest (Android), returns to the home screen and
   removes port forwards, except a live viewer stream's. Result `ok` with
   `{ steps[], uninstalled[], cleared[] }`, or `error` `device_unreachable`, `cleanup_failed`,
   `cleanup_timeout`, `cleanup_tool_missing`. Finish before the deadline so the Hub gets an answer.

## Hub rules

- A `lease.grant` that is refused or unanswered releases the lease; the next lease's larger token
  fences out any grant the Node may have applied anyway (`outcomeUnknown` errors are never retried
  under a new `command_id`).
- Error classes reported to callers: `node_offline`, `rejected`, `failed`, `not_acknowledged`,
  `timeout`, `node_disconnected`. Only `failed` counts against the device (quarantine).

## Media channel

Node → Hub: first a text frame `{"type":"stream.meta","codec":"h264","width":…,"height":…}`, then
binary frames: flags byte (bit 0 config, bit 1 keyframe), 8-byte big-endian pts in µs, H.264 Annex
B access unit. Config is sent when it changes (start, rotation, encoder restart).

Hub → Node: text `{"type":"input","fencing_token":"…","event":{…}}` with `event` one of
`{kind:"touch", action:"down"|"move"|"up", x, y}` (stream pixels), `{kind:"key", keycode}` (Android
key codes; the iOS Node maps 3 → Home, 187 → app switcher), `{kind:"text", text}`.

## Tunnel channel

Hub → Node: `{"type":"http.request","id":N,"method":"GET"|"POST"|"DELETE","path":"/session/…","body":"…"}`.
Node → Hub: `{"type":"http.response","id":N,"status":200,"body":"…"}`. Requests may be concurrent and
answered out of order. The Node forwards only `/session…` and `/status` to its local Appium and
answers anything else with `403`; `502` when Appium does not answer.

## Versioning

- Additive changes (new optional fields, new message types a receiver may ignore) stay v1.
- A Node that does not know a `command_type` cannot parse the command and ignores it; the Hub sees
  `not_acknowledged`. So the Hub only sends command types a Node supports: a Node lists them in
  `node.hello` `supported_commands` (plain strings), stored as `nodes.supported_commands`; a Node
  that lists none runs the original six. `NodeGateway.sendCommand` refuses any other type up front
  (`rejected`).
- A breaking change is v2: the Hub serves both during migration and negotiates by
  `protocol_version` in `node.hello`.
- Every change: schema → `proto:gen` → Rust types → a fixture → both test suites.
