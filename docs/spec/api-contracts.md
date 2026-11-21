# API contracts

External APIs of the Hub. Hub↔Node messages are in `docs/spec/node-protocol.md`.

## Authentication

| Surface             | How                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| REST `/xenon/api/*` | `X-Xenon-API-Key: <key>`, `Authorization: Bearer <key>`, or `?apiKey=<key>` where headers are impossible |
| Viewer WebSocket    | `?apiKey=<key>` (or the header)                                                                          |
| WebDriver `/wd/hub` | `X-Xenon-API-Key`, Bearer, or basic auth with the key as password (`http://xenon:<key>@hub/wd/hub`)      |
| Socket.io           | `auth: { key }` in the handshake, or the header                                                          |
| Node channels       | see `node-protocol.md`                                                                                   |

Only `/xenon/health`, the dashboard bundle under `/xenon/` and, in single-machine mode (no
`XENON_NODE_TOKEN`), the legacy Socket.io `/nodes` namespace are open (`security.md` gap 10). With no `XENON_API_KEY`
outside production every caller is the default organisation's admin; in production the Hub refuses
to start without it.

One global key today (`XENON_API_KEY`); per-user and scoped keys are Planned
(`docs/spec/security.md`). Errors: `401` with a JSON body.

## v1 sessions — `/xenon/api/v1/sessions` (Built)

A session is a lease on one device for one owner.

### `POST /`

```json
{
  "capabilities": {
    "platformName": "Android",
    "appium:platformVersion": "17",
    "appium:udid": "optional",
    "xenon:tags": ["smoke"],
    "xenon:reservedBy": "alice",
    "xenon:build": "nightly-42",
    "xenon:name": "login"
  },
  "ttlMs": 300000,
  "queueTimeoutMs": 300000,
  "priority": 0,
  "waitMs": 0
}
```

Matching: `platformName` (case-insensitive), `appium:platformVersion` (prefix), `appium:udid`,
`xenon:tags` (all), `xenon:reservedBy` (makes that owner's reserved devices eligible and preferred).
`waitMs` (≤ 120 000) holds the request open until served.

| Status | Body                                                                                                                             |
| ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `201`  | `{ status: "ALLOCATED", sessionId, leaseId, fencingToken: "<decimal>", expiresAt, device: { id, udid, nodeId, platform, sdk } }` |
| `202`  | `{ status: "QUEUED", sessionId, position, deadlineAt }`                                                                          |
| `503`  | `{ status: "FAILED", sessionId, reason }`                                                                                        |
| `408`  | `{ status: "TIMED_OUT", sessionId, reason }`                                                                                     |

`fencingToken` is a string: it is 64-bit and must not pass through a JSON number.

### `GET /:sessionId`

The current outcome (same shapes, plus `CANCELLED`, `ENDED`, `EXPIRED`). `404` if unknown.

### `POST /:sessionId/renew` — `{ "ttlMs": 300000 }`

`200 { sessionId, expiresAt }`, or `409` when the lease is no longer held.

### `DELETE /:sessionId[?result=failed&reason=...]`

Cancels a queued request or ends an allocated session, recording `result` in history. `204`, or
`404` when there was nothing to end.

## v1 devices — `/xenon/api/v1/devices` (Built)

`GET /` → devices known through Nodes:

```json
[
  {
    "id": "…",
    "udid": "…",
    "name": "Google Pixel 9 Pro XL",
    "platform": "android",
    "osVersion": "17",
    "state": "AVAILABLE",
    "stateReason": null,
    "nodeId": "…",
    "nodeName": "mac-lab-01",
    "nodeOnline": true,
    "viewers": 0
  }
]
```

### Live screen — WebSocket `/xenon/api/v1/devices/:udid/screen?apiKey=…&session=…`

- Refused at upgrade: `401` bad key, `404` unknown device, `409` Node offline.
- Server → client text: `{type:"status", state:"starting"|"streaming", control}`,
  `{type:"meta", width, height}`, `{type:"error", message}`, `{type:"ended", reason}`.
- Server → client binary: 1 byte flags (bit 0 codec config, bit 1 keyframe), 8 bytes big-endian
  pts (µs), H.264 Annex B access unit. The client prepends the last config to each keyframe.
- Client → server text (only honoured when `session` holds the device's lease):
  `{t:"touch", a:0|1|2, x, y}` (down/up/move, stream pixels), `{t:"key", code}` (Android key code;
  3 Home, 4 Back, 187 Recents/App switcher), `{t:"text", s}` (≤ 300 chars).

## Reservations — `/xenon/api/reservation` (Built, legacy shape kept)

| Request                                                                               | Result                                                                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /`                                                                               | `{ success, reservations: [{ udid, host, name, platform, reservedBy, reservedUntil, reservationReason, remainingMs }] }` |
| `POST /:udid/reserve` `{ reservedBy, duration: "1h"\|"2h"\|"4h"\|"8h"\|ms, reason? }` | `200`; `400` bad input; `404` unknown; `409` reserved by someone else or busy. Same owner again extends it.              |
| `POST /:udid/release`                                                                 | `200`; `400` not reserved; `404` unknown                                                                                 |

## Device administration — `/xenon/api/devices` (Built)

| Request                                         | Result                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `POST /:udid/block` `{ reason? }`               | → `MAINTENANCE`; `409` while leased/reserved                      |
| `POST /:udid/unblock`                           | leaves maintenance; `AVAILABLE` only if the Node reports it ready |
| `POST /:udid/quarantine` `{ reason }`           | → `QUARANTINED`; `400` without reason; `409` while leased         |
| `POST /:udid/unquarantine`                      | clears quarantine and failure count                               |
| `GET` / `POST /:udid/tags` `{ tags: string[] }` | read / replace tags                                               |

## WebDriver — `/wd/hub` (Built)

W3C WebDriver for Appium clients (ADR-0008).

- `GET /status` → `{ value: { ready: true, message } }`.
- `POST /session` — W3C capabilities (`alwaysMatch` + first `firstMatch`). Matching as for v1
  sessions; `xenon:queueTimeoutMs` (default 300 000) bounds the wait. The Hub pins `appium:udid` and
  defaults `appium:automationName` (UiAutomator2 / XCUITest). Returns Appium's response; its
  `sessionId` is the client's session id. Failure: `500 { value: { error: "session not created", message } }`.
- `GET|POST|DELETE /session/:id/...` — forwarded to Appium unchanged; every command renews the
  lease. Unknown or ended session: `404 { value: { error: "invalid session id" } }`. `DELETE
/session/:id` ends the session and frees the device.
- Request bodies up to 64 MB.

## Planned

| Endpoint                                                              | Purpose                              |
| --------------------------------------------------------------------- | ------------------------------------ |
| `POST /api/v1/executions`, `GET /api/v1/executions/:id`, `/artifacts` | test runs and evidence               |
| `POST /api/v1/devices/:id/install`, `/reboot`                         | direct device operations             |
| `GET /api/v1/nodes`, `/nodes/:id/health`                              | Node inventory on the v1 path        |
| `/api/v1/orgs`, `/users`, `/api-keys`, `/audit`                       | enterprise                           |
| `/ws/events`                                                          | live dashboard events on the v1 path |

New endpoints go under `/api/v1` (or `/xenon/api/v1` while the dashboard prefix remains); a
breaking change needs `/v2`.
