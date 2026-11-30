# ADR-0031: Self-healing in the Hub, and Selector Health

Status: accepted, 2026-11-27

## Context

The Xenon plugin (2.39) heals element locators. When a find answers "no such element", it looks
at the page and answers with the element the locator most likely meant, in up to five tiers:

1. Resilio: a stored tree path.
2. Fuzzy XML: attribute similarity against a fingerprint.
3. OCR.
4. Visual AI.
5. An LLM.

After each successful find it learns that element's fingerprint, and every heal is recorded.
**Selector Health** turns the heals into work for a team:

- each selector is to fix, verifying, fixed or muted;
- three clean builds after a fix resolve it;
- a heal reopens it;
- plugin clients read heals through `/xenon/api/healing/*` and the MCP tools
  `xenon_healing_events` and `xenon_selector_health`, and get a `healing_event` webhook.

The Hub already proxies every `/wd/hub` command through the session's tunnel
(`AutomationService`). Over the same tunnel it can ask Appium for the page source or a rect.

## Decision

### Where healing runs

**In the Hub, on the tunnel.** Healing applies to a root `POST /session/:id/element` whose answer
is 404 `no such element`. The Hub then:

1. fetches the page source;
2. scores the page's elements against the locator's fingerprint;
3. writes XPaths for the winner and keeps only those that select it alone in that source, with
   values escaped;
4. asks Appium for the first one, and answers the client with Appium's real element id.

The client never sees a synthetic id. The reply carries `X-Xenon-Healed: Fuzzy XML`. The timeline
gets a `heal` entry right after the find's own entry, and the find's entry records the success.

**The Hub's own requests carry no evidence.** Tunnel requests the Hub makes for itself (page
source, rect, type, candidate finds) carry `evidence: false`, a new optional field of
`TunnelRequest`. The Node takes no failure screenshot for them and spends none of the session's
screenshot budget. An older Node ignores the field. The client's original failed find was
screenshotted as usual before the Hub healed it; that artifact stays, and no timeline entry
points at it.

### When it does not heal

- **Without a fingerprint, never.** The plugin's Fuzzy XML also scores against the selector's
  keywords when nothing was learnt. That can end an explicit wait on the wrong element, or turn an
  "is absent" assertion around, for every existing `/wd/hub` client. So the Hub heals only a
  locator that found an element before, in the same organisation and app.
- **Not on type and position alone.** A winner needs all three:
  - a total score of at least 0.6;
  - one identity attribute with a similarity of at least 0.8;
  - a lead of 0.05 over the next element.

  Position weighs 2 instead of the plugin's 5. A loading screen's button in the same place is
  never taken for the real one.

- **Not too often.** After a failed attempt, the same locator is not tried for 3 s. After that, an
  unchanged page source is not scored again. An explicit wait that polls for an absent element
  costs one page source per cooldown.
- **Only some finds.** Healing covers the native context only. The Hub follows `POST /context`,
  and a session that asks for a browser (`browserName`) or starts in a webview
  (`appium:autoWebview`) is not native until it switches.
  It skips `-image` and `-custom` strategies, finds of elements (`findElements`) and child finds.
  In the plugin, `findElements` never heals either, since an empty list is not an error.
- **Not when it is off.** `XENON_SELF_HEALING` is the Hub's default (on unless `0`, `false`,
  `no` or `off`). A session's own choice wins either way: `xenon:selfHealing: true` turns it on
  even where the default is off, and `false` turns it off. The plugin's
  `xe:options.healingTiers` translates to it: a list with tier 1 or 2 is on; `[]`, or a list
  without either, is off. Tiers 3 to 5 are ignored and logged. Off means neither healing nor
  learning.

### Learning

After a successful root find, the Hub learns in the background, one session at a time, off the
reply path. Learning is skipped when a fingerprint already exists, and costs one rect, one type
and one page source. The element is the one node of the source with that rect (and type). If the
element has gone, or nested containers share its rect, nothing is stored.

**The fingerprint stores:**

- the identity attributes: `resource-id`, `content-desc`, `text`, `hint` on Android; `name`,
  `label` on iOS;
- the type;
- the rounded rect.

It never stores `value`, nor the text of a field people type into (`EditText`, `TextField`,
`SecureTextField`, ...).

**Keys:** organisation, app (`appPackage` or `bundleId`, from Appium's answer, else the request;
`''` when neither), platform family, strategy and selector. A heal with a score above 0.7 replaces
the fingerprint.

### Storage

| Table                  | What it holds                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `locator_fingerprints` | One fingerprint per key.                                                                                                                                              |
| `healing_events`       | One row per heal, in the transaction that queues its `healing_event` webhook (`xenon_webhook_enqueue`, ADR-0028). Kept `XENON_HEALING_RETENTION_DAYS`, 90 by default. |
| `selector_states`      | No row means `active`.                                                                                                                                                |
| `selector_events`      | One row per change: `marked_fixed`, `verification_cancelled`, `verified`, `broke_again`, `muted`, `unmuted`.                                                          |
| `selector_finds`       | A build in which a selector under verification was found with no heal.                                                                                                |

**State changes:**

- `mark_fixed`: `active` or `resolved` to `pending`; it clears earlier finds.
- `cancel_verification`: `pending` to `active`.
- `mute`: any state but `muted` to `muted`.
- `unmute`: `muted` to `active`.
- A heal moves `pending` or `resolved` back to `active` and adds one to `regression_count`.

The service makes each change in one transaction, with the row locked, and audits it
(`selector.*`). A change from the wrong state is 409 with `currentStatus`; a selector the
organisation never healed is 404.

**Verification counts structured finds, not the timeline.** Timeline details are clipped and
capped, and a healed find there reads as a success. Instead, a successful root find of a `pending`
selector, in a session with a build, inserts `(state, build)`. The set of `pending` selectors is
cached for 30 s per organisation, so other finds cost no write. A selector is `resolved` once
three distinct builds found it since the fix. This is checked at each insert, and every 15 minutes.

### Routes and tools

The plugin's routes, at `/xenon/api/v1/healing` and at `/xenon/api/healing` (exempt from the
legacy guard):

- `events`, `selector-health`, `summary`, `selectors`, `selectors/detail`, `fingerprint`: these
  need `devices:read`;
- `POST selector/state`: needs `sessions:create`.

They keep the plugin's field names and add `appId`. `fingerprint` names the attributes it learnt,
never their values.

**Hotspots and the CI gate** (`devices:read`, both paths), from the plugin's `aggregateHotspots`:

- `GET /hotspots?windowDays&limit&tier&platform&status`: selectors healed in the window, most
  healed first, with the most frequent healed selector as `suggestedRewrite`, its share, the
  average confidence and first and last heal. `status` is `active` (default: no state, or
  `active`), `pending`, `resolved`, `muted` or `all`.
- `GET /hotspots/violations?windowDays&minHealCount&tier&platform&build`: the same for a CI job,
  seven days and five heals by default, `active` only, at most 100. Always 200: the pipeline
  decides what a violation means. `build` is a build's name (or id), matched through the heal's
  session.
- One SQL query over `healing_events`, grouped by app, strategy and selector, joined to
  `selector_states`. Unlike the plugin, the state filter applies before the limit, so a muted
  selector never takes a place. As in the plugin, only the window's 5000 most recent heals are
  read, and every count covers those. Heals on devices hidden from the caller (team pools, ADR-0038)
  are excluded inside the query, so they are in no count either.

**The digest.** `POST /healing/digest/send { windowDays, limit, minHealCount }` needs
`webhooks:manage`. It takes the organisation's `active` hotspots that the caller could read:
heals on devices hidden from them (team pools, ADR-0038) are left out, and a key limited to a
team is held to that team even when its role is org admin (`hiddenUdidsHeldToTeam`), since
whoever manages webhooks can point one anywhere and must not carry other teams' selectors out
through it. An org admin or platform admin without a team limit gets every team's: a recorded
choice, as they can read all of it anyway; a digest ever sent with no caller (a schedule) would
be organisation-wide for the same reason. It queues one
`selector_health_digest` event (ADR-0028) through `xenon_webhook_enqueue` in one transaction, is
audited as `selector.digest_sent`, and answers `{ sent, windowDays, hotspotsIncluded }`. `sent`
counts the deliveries queued, one per active webhook that subscribes and whose backlog is not
full (1000 waiting). The payload is the plugin's: `windowDays`, `totalHeals`, `distinctSelectors`,
`hotspots`, each hotspot's `state` in the plugin's snake_case fields with the Hub's camelCase
ones beside them. Defaults are 7 days, 5 selectors and
2 heals. The dashboard's Selector Health page has a "Send digest now" button for whoever may
manage webhooks. Nothing sends it on a schedule; a CI job or cron calls the route.

**The plugin's older reads**, at `/xenon/api/healing` only (`devices:read`), in its shapes:

- `GET /selector?value&windowDays`: one selector by its text, any strategy or app.
- `GET /state/muted?limit&offset`: the muted selectors.
- `GET /state/:strategy/:value?appId`: one state, or `{ state: null }`. A state is per app here;
  without `appId`, the app whose state changed last answers.

The Hub records who acted, not with which key, so `muted_by_api_key` and `fixed_by_api_key` are
null, and `muted_by` and `fixed_by` (`{ type, id }`) are added.

The MCP tools `xenon_healing_events` and `xenon_selector_health` need `devices:read`. The
dashboard's Selector Health page lists the tabs and their actions.

## Consequences

- A learnt locator can still heal to the wrong element in one case: exactly one element is left
  that shares the original's identity attributes. Examples: an indexed XPath into a list after
  the list shrank, or a test that expects an element to be absent while a twin remains.
  `xenon:selfHealing: false` turns it off for such suites.
- On Android a label's on-screen `text` is learnt, and a healed XPath may name it. That text then
  sits in `healing_events`, the timeline, the `healing_event` webhook and the MCP answer, as in
  the plugin. The text of a field people type into never does.
- Learning is tried once per locator per Hub process, whatever comes of it. An element that
  cannot be pinned down costs one page source once, not on every find.

- Plugin suites that relied on healing heal in the Hub too, once a locator has been learnt. A
  first run on a new app heals nothing.
- A heal costs the find's implicit wait, plus one page source, plus one find. Learning costs three
  requests per new locator, in the background. On a slow iOS page source a heal can add a second
  or more.
- The absolute-path candidate (the last one tried) is unverified on iOS, where the page source's
  `AppiumAUT` wrapper may not be part of what XCUITest evaluates. The attribute candidates come
  first.
- Learning's requests share the tunnel with the client's. Appium serialises them, so a client
  command may wait behind one.
- Not built:
  - the plugin's tiers 3 to 5: OCR, Visual AI, LLM (XEN-186 continues);
  - `healed_` element ids, which only those tiers produced;
  - the plugin's lab-wide switch in the dashboard (the Hub's is `XENON_SELF_HEALING`).

## Amended 2026-11-29

Decided with the owner; the full decision is ADR-0047. The text above stands as it was decided.

- **Tiers 3 to 5 are built**: OCR, then Visual AI, then an LLM, after Fuzzy XML. They are no
  longer ignored.
- **"The client never sees a synthetic id"** no longer holds for OCR and Visual AI. When no real
  element of the page is plainly under what they found, they answer a virtual element
  (`omni_heal_ocr_…`, `omni_heal_ai_…`), which the vision commands act on (ADR-0041).
- **"Without a fingerprint, never"** no longer holds for OCR and Visual AI. They may use the text
  a locator names outright (an accessibility id, an XPath `@text`, ...). An `id` locator that was
  never learnt still heals nothing.
- **`healingTiers`** is read as the plugin's `coerceHealingTiersCap` and kept as
  `xenon:healingTiers`. A list of only 3 to 5 now turns healing on. An unreadable list is the
  local tiers `[1, 2, 3]`.
- **`X-Xenon-Healed`** and the heal's `tier` name the tier that healed it.

## Amended 2026-11-30

The organisation switch (XEN-186) is built; the text above stands as it was decided.

- **Per-organisation default.** `healing_settings` holds an organisation's own default
  (`enabled`). The order is the session's `xenon:selfHealing` (or `healingTiers`), then the
  organisation's setting, then the Hub's `XENON_SELF_HEALING`. With no row, the Hub's applies.
- **Routes.** `GET /xenon/api/v1/healing/settings` (`devices:read`) answers `enabled` (null when
  none is saved), `hubDefault` and `effective`. `PUT` (`healing:manage`, org admins only) takes
  `{ enabled: true | false | null }`, where null removes the row. Both are on the v1 path only,
  not on the plugin's `/xenon/api/healing`. A change is audited as `healing.settings_update`,
  with the value and the effective default before and after.
- **When it applies.** The setting is read when a session starts, and cached per organisation
  for 30 s (bounded). A change through this Hub applies to the next session. Other Hubs pick it
  up within 30 s. A running session keeps what it started with.
- **Dashboard.** Selector Health shows the effective default to everyone. Org admins get the
  switch and "Use Hub default".
- No longer "not built": the lab-wide switch.
