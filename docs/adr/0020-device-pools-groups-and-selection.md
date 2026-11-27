# ADR-0020: Device pools, groups, metadata and selection

Status: accepted, 2026-11-22

## Context

A session request can name a platform, an OS version prefix, a udid and tags (`xenon:tags`).
It cannot ask for a model or manufacturer (the Hub does not store either: `model` is folded into
`name`, and the protocol has no manufacturer), for a capability (ADR-0019 stores them, nothing
selects on them), or for a named set of devices. Nothing limits who in an organisation may take a
device: every member with `sessions:create` can get every device of the organisation. The PRD asks
for groups and pools (DEV-009), custom metadata (DEV-008) and allocation by model, manufacturer,
tags and capabilities (SCH-003, SCH-004).

## Decision

### Model and manufacturer come from the Node

`ReportedDevice` gains optional `manufacturer`. Android reports `ro.product.manufacturer`; iOS
reports `Apple`. The Hub stores `model` and `manufacturer` on the device on every inventory (null
when not reported) and returns them from `GET /xenon/api/v1/devices`. `name` is unchanged.

### Metadata is set by people and only shown

`Device.metadata` is a JSON object of strings, at most 32 keys of up to 64 characters, values up to
256, set with `PUT /xenon/api/v1/devices/:id/metadata` (`devices:maintain`) and returned with the
device. It is not a selector: tags already select, and a second matching language is not needed
yet. An inventory never writes it.

### Groups name a set of devices; pools say who may use them

- A **group** is a named set of devices of one organisation. A device may be in many groups.
  `xenon:group` in a request limits it to the group's devices. Groups restrict nothing.
- A **pool** is a named set of devices plus the users and service accounts allowed to use them. A
  device is in at most one pool. A pooled device is granted only to a session or reservation whose
  creator is listed on the pool, whatever else the request says (`appium:udid` included).
  `xenon:pool` limits a request to that pool's devices; without it a member may still get a pooled
  device, after every free unpooled one.
- There is no bypass: an organisation admin or the bootstrap key who wants a pool's devices adds
  themselves to it. Group permissions (IAM-005) are XEN-150, built as teams on pools (ADR-0038); pools shared across organisations
  (SEC-012) are XEN-152.
- Membership is keyed by the device's udid within the organisation, not by the device row's `id`:
  a device that comes back under another host gets a new row (`(udid, host)` is the key), and must
  come back still restricted.
- Both are managed under `/xenon/api/v1/pools` and `/xenon/api/v1/groups`: read with
  `devices:read`, changed with `devices:maintain`. Another organisation's pool or group is 404.
  Every change is audited (`pool.*`, `group.*`).

### Selectors

| Capability           | Matches                                                      |
| -------------------- | ------------------------------------------------------------ |
| `xenon:model`        | `model`, case-insensitive, whole value                       |
| `xenon:manufacturer` | `manufacturer`, case-insensitive, whole value                |
| `xenon:group`        | devices in the named group                                   |
| `xenon:pool`         | devices in the named pool (the creator must be listed on it) |
| `xenon:capabilities` | devices whose reported list contains every name              |
| `xenon:tags`         | devices carrying every tag (unchanged)                       |

Added 2026-11-26 (XEN-181), so the plugin's device filters have something to become (ADR-0027):

| Capability                             | Matches                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------- |
| `xenon:udids`                          | any one of the listed devices                                           |
| `xenon:minVersion`, `xenon:maxVersion` | OS version bounds, compared number by number (17.10 is newer than 17.9) |
| `xenon:node`                           | devices of the Node with that name (any case) or id                     |
| `xenon:nodeHost`                       | devices of a Node whose name or address contains the text               |
| `xenon:deviceClass`                    | `phone` or `tablet`, told from an Apple model (`iPhone…`, `iPad…`)      |

- `xenon:maxVersion` bounds only the components it names: `17` admits 17.4, `17.3` does not. A
  device whose version is not dotted numbers matches no bound.
- `xenon:deviceClass` matches no Android device: nothing a Node reports says whether one is a
  phone or a tablet. It is refused for neither platform, so a mixed request still gets an iPhone.
- Not run against a real Node; `device-pools.pg.spec.ts` covers each on Postgres.

- A malformed selector (not a string, or not an array of strings) is refused with 400 before the
  request is queued. Before this, a non-array `xenon:tags` was ignored and matched any device.
- A group or pool name that does not exist is refused with 400. Naming a pool the creator is not
  listed on is 403, like naming someone else's reservation.
- Every rule is also checked in the lease query when the request is served, so a member removed
  from a pool, a group emptied or a pool deleted while the request waits takes effect at once; a
  request left with no possible device waits until its queue timeout.
- `xenon:capabilities` treats an unknown list (an older Node) as not matching. ADR-0019 lets an
  unknown list through for actions on a device already held, where the Node's `supported_commands`
  still decides; a request that asks for a capability must not get a device that cannot be shown to
  have it, and `supported_commands` is not stored where the lease query can read it.

## Consequences

- Pools gate grants only. Anyone of the organisation with `streams:view` can still watch a pooled
  device's screen, and a session already running is not ended when its creator leaves the pool or
  the device joins one.
- A reservation made before its device was pooled, or by someone since taken off the pool, is not
  extended; it runs out, and its holder cannot use the device meanwhile.
- Removing someone from an organisation removes them from its pools, so joining again grants no
  pool. A disabled service account stays listed but cannot authenticate.
- Allocation still happens in one SQL statement in `LeaseService.acquire`; the new filters are more
  conditions on it, and `reserve` applies the same pool rule.
- An unknown selector name is still ignored (Appium clients send many capabilities we do not read).
- Clients that sent `xenon:tags` as a string now get 400 instead of any device.
- The dashboard shows nothing of pools, groups or metadata yet; they are managed over the API.

## Verified (2026-11-22)

- Real Node with the Pixel 9 Pro XL and the Samsung SM-G965F: both report `model` and
  `manufacturer` (`Google`, `samsung`) and the Hub stores and returns them.
- On that Node, through `POST /xenon/api/v1/sessions` with the bootstrap key: with the Samsung in a
  pool without it, `xenon:manufacturer: SAMSUNG` queued and `xenon:pool` was 403; once it was on
  the pool, `xenon:pool` was allocated the Samsung. `xenon:model` with `xenon:capabilities` got the
  Pixel, an unknown capability queued, `xenon:tags` as a string and an unknown group were 400.
  Cleanup after each session ran with every installed app kept.
- Postgres suites (`device-pools.pg.spec.ts`, the isolation matrix): a pooled device is never
  granted or reserved off the pool (by udid included), stays pooled under another host, is served
  to a queued request once its creator joins, not after they leave, and goes to one of two members
  asking at once; another organisation's pools, groups, udids and members are unknown. A malformed
  selector on `/wd/hub` is a WebDriver `invalid argument` (`automation.pg.spec.ts`).

## Not verified

- An iPhone on a real Node reporting `manufacturer` (`Apple` is set without asking the device; unit
  tested only).
