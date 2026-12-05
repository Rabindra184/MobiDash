# Dashboard screens for built features that have none

## Why

Several features work through the API, CLI or MCP but have no place in the dashboard, so people
who work in the dashboard do not know they exist or cannot use them without scripts. This batch
gives each one a screen. It is dashboard work only: every route below exists, is permission
checked and tested in the Hub, and is described in `packages/cli/openapi/xenon-v1.yaml`.

## Goals

1. **Device settings during a session**, in Remote control's Tools while the viewer holds control:
   locale, time zone, GPS location (or clear it), appearance, font size, display density, device
   time. `POST /v1/sessions/:id/device-config` on the control session. Only settings the device
   lists in its capabilities (`device.locale`, `device.time_zone`, ...) are shown; a device with
   none shows nothing. Each apply sends only the settings changed. The panel says that cleanup
   puts every setting back when control ends.
2. **Pools**, an Organisation tab beside Teams: list, create, rename and describe, choose devices
   (by udid, from the device list) and members (people, service accounts, teams), delete.
   `GET|POST /v1/pools`, `GET|PATCH|DELETE /v1/pools/:id`. Editing needs `devices:maintain`;
   viewers see the list read only. The errors the API names (`name_taken`,
   `device_in_another_pool`, `unknown_member`) are shown in words.
3. **Quarantine and unquarantine** a device by hand, on Devices beside Block, with a required
   reason. `POST /v1/devices/:id/quarantine|unquarantine`; 409 while leased or reserved is shown
   as such.
4. **Device metadata**, on the device detail: view, and edit as key and value rows (at most 32
   keys of 1 to 64 characters, values up to 256). `PUT /v1/devices/:id/metadata`.
5. **Private-network tunnels**, a new Fleet page: list (open, expired, closed, whether the
   tester's client is attached), create (name, `host:port` allowlist, lifetime), close. After
   creating, it shows the `xenon-tunnel` command and the capability a session passes
   (`xenon:networkTunnel`). `GET|POST /v1/network-tunnels`, `DELETE /v1/network-tunnels/:id`.
6. **Agent leases**, a Reservations tab: the organisation's live SDK and MCP leases, who holds
   them, which devices, waiting or granted, since when. `GET /v1/sdk/leases`. View only: ending a
   lease needs its token, which the list never carries.
7. **Network-capture CA**, a download link in the session's Network panel for
   `GET /v1/network-capture/ca` (`xenon-capture-ca.pem`).

## Non-goals

- Network conditions (profiles, packet loss, airplane mode) during a session: they run only
  through an Appium session today and need a new Hub route. Next batch.
- Screen-lock PIN: Android only and it touches the phone's real lock; stays API only.
- Starting sessions or session groups from the dashboard.
- Ending another holder's agent lease (the API does not allow it without the token).

## Constraints

- `docs/spec/design-system.md` and its checklist: ink and grey chrome, colour only for data or
  state beside a word, tokens only, Geist Mono for identifiers only, borders before shadows.
- Every write uses the existing `apiFetch` with CSRF; permissions are read from the principal as
  existing screens do, and buttons a role cannot use are hidden or disabled with the reason.
- No route, schema or protocol change. No new dependency.
- Each item ships as its own pull request, checked in the browser against the running Hub.
- Phones are touched only through the demo app; device settings are tried on the iPhone and
  checked to be put back by cleanup.

## Approaches

- **In the pages people already use (chosen).** Each feature goes where its subject already
  lives (a device's settings in Remote control, pools beside teams, tunnels under Fleet), reusing
  those pages' permission checks and layout.
- One new admin page holding everything: quicker to build, but it separates features from what
  they act on and duplicates permission logic.
- A generic API explorer in the dashboard: covers everything at once but serves no one well.

## Left to the builder

Component layout inside each panel, empty and error states in the design system's patterns, and
the pure models the panels use (validation, request building), unit tested like the existing
`*Model.ts` files in `packages/hub/web/src` with specs in `packages/hub/test/dashboard`.
