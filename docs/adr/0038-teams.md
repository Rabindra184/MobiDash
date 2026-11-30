# ADR-0038: Teams on pools (XEN-150)

Status: accepted, 2026-11-27

Superseded in part by XEN-070 (2026-11-29): the legacy path's Socket.io events are gone, so the gap
noted for them no longer exists.

## Context

The Xenon plugin groups people into teams:

- A phone belongs to at most one team. A phone with no team is shared.
- People outside a phone's team cannot see it or the sessions and recordings on it.
- An app can belong to a team.
- An API key can be limited to one team, and a test can stay within one of its teams with
  `xe:options.team`.
- The plugin's projects are a name and a team that nothing else reads. It has no quotas.

Here, pools (ADR-0020) already decide who may use a device. A pool lists the people and service
accounts its devices are granted to, and a device is in at most one pool. Pools hide nothing:
everyone in the organisation sees every device and session.

**Decided with the user, 2026-11-27:** teams sit on pools rather than replacing them, and a team's
devices are hidden from people outside the team, as in the plugin.

## Decision

### Teams

A team (`teams`, `team_members`) is a named set of users and service accounts of one organisation.
Routes are under `/xenon/api/v1/teams`.

- Reading needs `devices:read`. An org admin sees every team; anyone else sees the teams they are
  in, and a key limited to a team sees only that team.
- Creating, renaming, deleting and changing members needs `members:manage`. Each change is
  audited (`team.create`, `team.update`, `team.delete`, `team.member_add`, `team.member_remove`).
- Members must belong to the team's organisation. Removing someone from the organisation removes
  them from its teams.
- A team cannot be deleted (409 `team_in_use`) while a pool lists it, an app belongs to it, or a
  usable key is limited to it. Deleting it would quietly open those devices and apps to the whole
  organisation, and widen the key.
- Another organisation's team, or one the caller may not see, is 404.

### A pool can list teams

A pool member may be `{ type: 'team', id }`. The pool's devices then go to the team's members as
well as to the people listed by name.

The rule lives in one SQL fragment, `poolAllows` (`teams/access.ts`). The lease query, SDK leases,
reservations, the `xenon:pool` check and visibility all use it, so each one reads membership live:
adding someone to a team gives them its devices at their next request.

There is still no bypass: an org admin who wants a team's devices joins the team or the pool.

### One team at a time

`xenon:team` names one of the creator's teams, by id or name. The plugin's `xe:options.team`,
`teamId` and flat spellings are translated to it (ADR-0027).

- With it, only that team counts on pools that list teams. Being listed on a pool by name still
  counts.
- An unknown team is 400. A team the creator is not in is 403.
- A request is stored with the team's id, so renaming the team cannot change what a waiting
  request may take.

An API key can be limited to one team (`api_keys.team_id`, `teamId` on `POST /v1/api-keys`).

- The key's owner must be in the team.
- A key limited to a team can only create keys limited to the same team.
- Its sessions, session groups, SDK leases and reservations get the team as if they had named it.
  Naming another team is 403.
- If the owner leaves the team, the key no longer reaches the team's devices.

### Hidden from everyone else

A device is hidden from a principal when its pool lists at least one team and the pool does not
let that principal use it. Org admins, platform admins and the bootstrap key see everything.

A hidden device is left out of lists and answered as unknown (404 or "not found") everywhere it
is addressed:

- the device list and history, screen viewers and stream tokens (an open viewer is closed at its
  next re-check);
- every `/sessions/:id` and `/session-groups/:id` route (`router.param`), and session history,
  its summary and export, and builds;
- artifacts, heals and the Selector Health detail;
- SDK lease lists and the MCP device tools;
- reservations and the legacy tag read;
- lab health items, utilisation by device, and alerts.

What follows from it:

- A session's creator always sees their own session, even after leaving the team.
- A group is hidden whole when any member is.
- A pool of people only hides nothing, as before.
- Counts that name no device (lab totals, Prometheus metrics, per-Node device counts) are left
  as they are.

### Apps

A library app may belong to a team (`library_apps.team_id`). Only the team's members and org
admins see, download or install it; everyone else gets 404. An upload names `teamId` when it starts
(kept on the upload's artifact row, so completing it never changes the team), and a key limited
to a team always uploads to that team. The same file can be stored once per team and once shared;
of two shared copies completed at once, the first stays.

### Dashboard

- The Organisation page has a Teams panel: create, delete, and add or remove members, with the
  pools that list each team.
- A new API key can be limited to a team.
- An app can be uploaded for a team, and the app list says whose each app is.
- Pools are still edited over the API.

## Consequences

- Visibility is computed on each request from pool and team rows. It costs one small query per
  request.
- Team device limits were added later: see ADR-0046 (SCH-012, XEN-132).
- Not built:
  - projects, since the plugin's projects are a name and a team that nothing reads: a `projects`
    table would be a table nothing reads. They wait for executions (XEN-122);
  - project quotas and fair scheduling across teams (SCH-013), which the plugin does not have
    either;
  - per-team roles (a member has their organisation role) and fine-grained policies (IAM-015);
  - IP allowlists (IAM-014);
  - pool editing in the dashboard.
- Hiding is per device. A hidden device's udid can still show in audit records, webhook payloads
  (org admins only) and the legacy path's Socket.io events.
- Someone removed from a team mid-session keeps their session, but its live screen view closes,
  because the device is now hidden from them.
