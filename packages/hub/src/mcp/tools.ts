import { z } from 'zod';
import { ALL_PERMISSIONS, can, type Permission, type Principal } from '../auth/principal';
import type { MintedVia, StreamTokens } from '../auth/StreamTokens';
import { WEBDRIVER_TOKEN_TTL_MS } from '../auth/StreamTokens';
import { AGENT_DURATION_MS, SdkLeaseError, type SdkLeaseService } from '../lease/SdkLeaseService';
import type { SelectorHealthService } from '../healing/SelectorHealthService';
import type { AutomationService } from '../automation/AutomationService';
import { XENON_SCRIPT_KINDS, xenonScriptKind } from '../automation/pluginCompat';
import { SESSION_OWNED_BY_ANOTHER } from '../auth/sessionOwnership';
import { TeamVisibility } from '../teams/TeamVisibility';
import { ToolRefusal } from './refusal';
import {
  ARTIFACTS_MAX,
  HEALS_MAX,
  buildReport,
  FAILED_TESTS_MAX,
  FAILURE_DETAIL_MAX,
  RECENT_COMMANDS,
  SESSIONS_MAX,
  sessionReport,
  type ReportReaders,
  TEXT_MAX,
} from './runReports';
import { RecordingControlError, type RecordingControl } from '../recordings/RecordingControl';
// Types only: the library's module loads the artifact store, which this one must not need.
import type { AppLibraryError, AppLibraryService, AppView } from '../apps/AppLibraryService';

/**
 * The tools `/xenon/mcp` serves (docs/adr/0030), ported from the Xenon plugin with its names,
 * arguments, answers and error codes, so prompts and skills written for it keep working. Each
 * calls the Hub's services as the caller (never this Hub over HTTP): the organisation, the
 * permissions and the audit trail are the caller's, exactly as on REST.
 *
 * `xenon_start_recording` and `xenon_stop_recording` record the caller's own session on a phone
 * mid-session (docs/adr/0048). The two run reports (`runReports.ts`) and `xenon_list_apps` (the
 * builds a session names as `xenon://<id>`, docs/adr/0060) are Xenon's own.
 */

/** Who calls, and where they reached this Hub. */
export interface McpCaller {
  principal: Principal;
  /** The origin `remoteServerUrl` points at: XENON_PUBLIC_URL's, else the request's. */
  origin: string;
}

export interface McpToolDeps {
  db: any;
  sdkLeases: SdkLeaseService;
  /** Heals and Selector Health (ADR-0031); without it their two tools are not served. */
  healing?: Pick<SelectorHealthService, 'events' | 'selectorHealth' | 'hasSession'> | null;
  /**
   * Whether a session heals unless it chooses (`XENON_SELF_HEALING`, ADR-0031), as
   * `xenon_lab_info` reports it; false when self-healing did not load.
   */
  selfHealingDefault?: boolean;
  /**
   * Appium sessions through `/wd/hub`; without it `xenon_execute_script` is not served. The tool
   * sends its script as the session's own command, so ownership, the lease, the timeline and the
   * answer are `/wd/hub`'s. `activeSessions` names the Xenon session of an Appium one, for the
   * recording scripts' own-session rule; without it those two scripts are refused.
   */
  automation?:
    | (Pick<AutomationService, 'command'> & Partial<Pick<AutomationService, 'activeSessions'>>)
    | null;
  /**
   * What the build and session reports read; without it (a reader did not load) neither report
   * tool is served.
   */
  reports?: ReportReaders | null;
  /** On-demand recording (docs/adr/0048); without it the recording tools answer unsupported. */
  recording?: Pick<RecordingControl, 'start' | 'stop'> | null;
  /**
   * The app library (XEN-111); without it (no artifact storage) `xenon_list_apps` is not served,
   * since a `xenon://` build could not be installed either (ADR-0060).
   */
  apps?: Pick<AppLibraryService, 'list'> | null;
  /** Signs the WebDriver token `xenon_session_capabilities` hands out. */
  tokens: StreamTokens;
  /** True when `XENON_API_KEY` is set: a bootstrap caller is then the key, else open dev mode. */
  bootstrapKeySet: boolean;
  hubVersion: string;
}

export interface McpTool {
  name: string;
  /** What the caller must hold to see and call it; null for any caller. */
  permission: Permission | null;
  description: string;
  params: z.ZodObject<any>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  run(args: any, caller: McpCaller): Promise<unknown>;
}

/** A tool's refusal: `error` and message go to the agent as a tool error. */
export { ToolRefusal } from './refusal';

/** Accepted and ignored, as in the plugin: the caller is the one `/xenon/mcp` signed in. */
const AUTH_TOKEN = z
  .string()
  .optional()
  .describe('Not used: you are already signed in. Leave it out.');

const refusalOf = (err: unknown): never => {
  if (err instanceof SdkLeaseError) throw new ToolRefusal(err.code, err.message);
  throw err;
};

interface DeviceRow {
  id: string;
  udid: string;
  host: string;
  name: string | null;
  platform: string | null;
  sdk: string | null;
  lifecycleState: string;
  connectionState: string;
  sessionId: string | null;
}

/**
 * The organisation's devices with who holds them now; the same rows the Devices page reads,
 * without those hidden from the caller (team pools, ADR-0038).
 */
async function devicesOf(db: any, principal: Principal): Promise<DeviceRow[]> {
  const hidden = await new TeamVisibility(db).hiddenUdids(principal);
  const rows: DeviceRow[] = await db.$queryRawUnsafe(
    `SELECT d.id, d.udid, d.host, d.name, d.platform, d.sdk,
            d.lifecycle_state AS "lifecycleState", d.connection_state AS "connectionState",
            (SELECT l.owner_id FROM device_leases l
              WHERE l.device_id = d.id AND l.kind = 'OWNERSHIP' AND l.owner_type = 'session'
                AND l.state = 'ACTIVE' AND l.expires_at > (now() AT TIME ZONE 'utc')
              LIMIT 1) AS "sessionId"
       FROM "Device" d
      WHERE d.organization_id = $1 AND d.node_id IS NOT NULL
      ORDER BY d.platform, d.name, d.udid`,
    principal.orgId,
  );
  return rows.filter((d) => !hidden.has(d.udid));
}

/**
 * What a WebDriver token stands on: the caller's key, their OAuth grant (ADR-0045), the bootstrap
 * key or open dev mode. Resolved again on every use, so revoking it refuses the token at once.
 */
function mintedVia(p: Principal, bootstrapKeySet: boolean): MintedVia | null {
  if (p.via === 'key' && p.keyId) return { kind: 'key', keyId: p.keyId };
  if (p.via === 'oauth' && p.grantId) return { kind: 'grant', grantId: p.grantId };
  if (p.via === 'bootstrap') return bootstrapKeySet ? { kind: 'bootstrap' } : { kind: 'open' };
  return null;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Xenon's option fields that say whose session it is or which lease: the tool decides them. */
const LAB_OPTION_FIELDS = [
  'accessKey',
  'token',
  'sessionToken',
  'leaseId',
  'leaseToken',
  'leaseMember',
];
const LAB_CAPABILITIES = ['xenon:lease', 'xenon:leaseMember'];

export function makeMcpTools(deps: McpToolDeps): McpTool[] {
  const { db, sdkLeases } = deps;

  const labInfo: McpTool = {
    name: 'xenon_lab_info',
    permission: null,
    description:
      "What this Xenon lab is and who you are in it: the hub's version and features, your " +
      'organisation, your role and the permissions your credential grants.',
    params: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false },
    async run(_args, { principal }) {
      return {
        version: deps.hubVersion,
        features: {
          sdkLeases: true,
          sessionGroups: true,
          selfHealing: deps.selfHealingDefault === true,
        },
        organizationId: principal.orgId,
        userId: principal.actor.id,
        actorType: principal.actor.type,
        role: principal.platformAdmin ? 'platform_admin' : principal.role,
        scopes: ALL_PERMISSIONS.filter((perm) => can(principal, perm)),
      };
    },
  };

  const listDevices: McpTool = {
    name: 'xenon_list_devices',
    permission: 'devices:read',
    description:
      'List Xenon lab devices, optionally filtered by platform (android/ios), status ' +
      '(free/busy/offline), and name (case-insensitive substring match). Returns ' +
      '{udid,name,platform,os,busy,lockedBy?,host} for each matching device. ' +
      'Two devices can share a udid when they are on different servers; host is the server ' +
      'that reports the device, and it tells them apart. ' +
      'A device you hold a lease on also has myLease {lockId,expiresAt}: when that lease ends ' +
      '(epoch ms). Release it with xenon_release_device when you are done.',
    params: z.object({
      authToken: AUTH_TOKEN,
      platform: z.enum(['android', 'ios']).optional().describe('Only devices of this platform.'),
      status: z
        .enum(['free', 'busy', 'offline'])
        .optional()
        .describe(
          'free: connected and not in use, so it can be leased. busy: in a session, a lease, a reservation, maintenance or cleanup. offline: not reachable.',
        ),
      name: z
        .string()
        .optional()
        .describe('Only devices whose name contains this text, in any letter case.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    async run(args, { principal }) {
      const mine = (await sdkLeases.list(principal.orgId)).filter(
        (l) =>
          l.state === 'granted' &&
          l.createdBy.type === principal.actor.type &&
          l.createdBy.id === principal.actor.id,
      );
      const myLease = new Map<string, { lockId: string; expiresAt: number }>();
      for (const lease of mine) {
        for (const d of lease.devices) {
          myLease.set(`${d.udid}\u0000${d.host}`, {
            lockId: lease.leaseId,
            expiresAt: lease.expiresAt ?? 0,
          });
        }
      }
      return (await devicesOf(db, principal))
        .map((d) => {
          const offline = d.connectionState !== 'CONNECTED';
          const busy = !offline && d.lifecycleState !== 'AVAILABLE';
          const lease = myLease.get(`${d.udid}\u0000${d.host}`);
          return {
            udid: d.udid,
            name: d.name ?? undefined,
            platform: (d.platform ?? '').toLowerCase(),
            os: d.sdk ?? undefined,
            busy,
            offline,
            ...(d.sessionId && { lockedBy: d.sessionId }),
            host: d.host,
            ...(lease && { myLease: lease }),
          };
        })
        .filter((d) => {
          if (args.platform && d.platform !== args.platform) return false;
          if (args.status === 'free' && (d.busy || d.offline)) return false;
          if (args.status === 'busy' && !d.busy) return false;
          if (args.status === 'offline' && !d.offline) return false;
          const name = typeof args.name === 'string' ? args.name.toLowerCase() : '';
          return !name || (d.name ?? '').toLowerCase().includes(name);
        })
        .map(({ offline: _offline, ...d }) => d);
    },
  };

  const acquireDevice: McpTool = {
    name: 'xenon_acquire_device',
    permission: 'reservations:own',
    description:
      'Acquire (lease) a lab device for exclusive use. Pass its udid, and its host from ' +
      'xenon_list_devices when two devices share that udid. Returns ' +
      '{udid,host,lockId,leaseToken,appiumCapabilities}. Start the Appium session on this device ' +
      'through xenon_session_capabilities with lockId and leaseToken: the lab gives a leased ' +
      'device only to a session of yours that names the lease. The caller MUST keep both lockId ' +
      'and leaseToken: they are required to later release the device via xenon_release_device. ' +
      'The lease needs no heartbeats and lasts 15 minutes, or durationMs (milliseconds) when you ' +
      'pass it: at least 1 minute and at most 24 hours, a value outside that being brought to ' +
      'the nearest limit. xenon_extend_device makes it last longer. Release the device with ' +
      'xenon_release_device as soon as you are done with it. ' +
      'Errors: not_found; ambiguous_phone (two devices share the udid: pass one of the hosts the ' +
      'message lists); all_matching_busy (the device is in use); quota_exceeded (your team holds ' +
      'as many devices as its limit allows); team_required (pass team: which of your teams ' +
      'the device is for).',
    params: z.object({
      authToken: AUTH_TOKEN,
      udid: z.string().describe("The device's udid, from xenon_list_devices."),
      host: z
        .string()
        .optional()
        .describe(
          "The device's host from xenon_list_devices, exactly as listed. Needed only when two devices share the udid (ambiguous_phone).",
        ),
      durationMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'How long the lease lasts, in milliseconds: 60000 (1 minute) to 86400000 (24 hours). 15 minutes when left out.',
        ),
      team: z
        .string()
        .optional()
        .describe(
          'One of your teams, by id or name: the team the device is counted against. Needed only when the lab answers team_required.',
        ),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(args, { principal }) {
      const named = (await devicesOf(db, principal)).filter((d) => d.udid === args.udid);
      const matches = args.host === undefined ? named : named.filter((d) => d.host === args.host);
      if (matches.length === 0) {
        const where = args.host ? ` on ${args.host}` : '';
        throw new ToolRefusal('not_found', `Device not found: ${args.udid}${where}`);
      }
      if (matches.length > 1) {
        throw new ToolRefusal(
          'ambiguous_phone',
          `Two or more servers have a device named ${args.udid}: ${matches.map((d) => d.host).join(', ')}. Pass { udid, host } with one of these hosts.`,
        );
      }
      const device = matches[0];
      const platform = (device.platform ?? '').toLowerCase();
      if (platform !== 'android' && platform !== 'ios') {
        throw new ToolRefusal('not_found', `Device ${args.udid} has no known platform`);
      }
      const answer = await sdkLeases
        .create(
          principal,
          {
            filters: { platform, udid: device.udid, host: device.host },
            reason: 'agent acquire',
            ...(args.durationMs !== undefined && { durationMs: args.durationMs }),
            ...(args.team !== undefined && { team: args.team }),
          },
          // Under an agent's OAuth grant, revoking the grant ends the lease (ADR-0045).
          { agent: true, ...(principal.grantId && { grantId: principal.grantId }) },
        )
        .catch(refusalOf);
      if (answer.status !== 'granted') {
        // waitMs is 0, so this does not happen; a lease must never be left waiting unseen.
        throw new ToolRefusal('all_matching_busy', 'The device is in use');
      }
      return {
        udid: answer.body.device.udid,
        host: answer.body.device.host,
        lockId: answer.body.leaseId,
        leaseToken: answer.body.leaseToken,
        appiumCapabilities: answer.body.appiumCapabilities,
      };
    },
  };

  const releaseDevice: McpTool = {
    name: 'xenon_release_device',
    permission: 'reservations:own',
    description:
      'Release a device lease previously created by xenon_acquire_device. Requires the ' +
      'lockId and leaseToken returned by that call.',
    params: z.object({
      authToken: AUTH_TOKEN,
      udid: z.string().describe("The leased device's udid, as xenon_acquire_device answered it."),
      lockId: z.string().describe('The lockId xenon_acquire_device answered.'),
      leaseToken: z.string().describe('The leaseToken xenon_acquire_device answered.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(args, { principal }) {
      await sdkLeases.release(principal.orgId, args.lockId, args.leaseToken).catch(refusalOf);
      return { released: true };
    },
  };

  const extendDevice: McpTool = {
    name: 'xenon_extend_device',
    permission: 'reservations:own',
    description:
      'Make a device lease from xenon_acquire_device last longer. Requires its lockId and ' +
      'leaseToken; durationMs is how long from now it should last at least (15 minutes when ' +
      'left out). A lease never gets shorter, and lasts at most 24 hours after it was taken. ' +
      'Returns {lockId,expiresAt}, expiresAt being when it ends (epoch ms).',
    params: z.object({
      authToken: AUTH_TOKEN,
      lockId: z.string().describe('The lockId xenon_acquire_device answered.'),
      leaseToken: z.string().describe('The leaseToken xenon_acquire_device answered.'),
      durationMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'How long from now the lease should last at least, in milliseconds. 15 minutes when left out.',
        ),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(args, { principal }) {
      const { expiresAt } = await sdkLeases
        .extend(principal.orgId, args.lockId, args.leaseToken, args.durationMs ?? AGENT_DURATION_MS)
        .catch(refusalOf);
      return { lockId: args.lockId, expiresAt };
    },
  };

  const sessionCapabilities: McpTool = {
    name: 'xenon_session_capabilities',
    permission: 'sessions:create',
    description:
      "What appium-mcp's create-session call needs to run an Appium session on this Xenon lab " +
      'as you. Returns {remoteServerUrl, capabilities, expiresAt}: pass remoteServerUrl and ' +
      "capabilities to the create-session tool unchanged. Pass your app's own capabilities here " +
      "as capabilities (one flat object): they are put into the answer's alwaysMatch. What the " +
      'lease sets keeps its value; ignored lists the names of capabilities of yours that were ' +
      'left out for that reason. With a device from xenon_acquire_device, pass its lockId and ' +
      'leaseToken: the capabilities then name that device and its lease. remoteServerUrl carries ' +
      'a credential that works only for WebDriver on this lab; expiresAt (epoch ms) is when it ' +
      'ends: a day at most, never later than the credential you connected with. Ask again for ' +
      'each new session.' +
      // Named only where the library is served: a reference would be refused without it.
      (deps.apps
        ? ' To test a build from the lab\'s app library, pass "appium:app": "xenon://<appId>" ' +
          '(from xenon_list_apps) with its platformName: the lab installs it before the session ' +
          'starts.'
        : ''),
    params: z.object({
      authToken: AUTH_TOKEN,
      lockId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'The lockId xenon_acquire_device answered, to start the session on that leased device. Pass it with leaseToken, or neither.',
        ),
      leaseToken: z
        .string()
        .min(1)
        .optional()
        .describe('The leaseToken xenon_acquire_device answered. Pass it with lockId, or neither.'),
      capabilities: z
        .union([z.record(z.string(), z.unknown()), z.string()])
        .optional()
        .describe(
          "Your app's own capabilities, as one flat object of W3C names, for example " +
            '{"platformName":"Android","appium:automationName":"UiAutomator2",' +
            '"appium:appPackage":"com.android.settings","appium:appActivity":".Settings"}. ' +
            "They are put into the answer's capabilities.alwaysMatch. Not {alwaysMatch, firstMatch}. " +
            'The same object as a JSON string is taken too.',
        ),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    async run(args, caller) {
      const { principal } = caller;
      if ((args.lockId === undefined) !== (args.leaseToken === undefined)) {
        throw new ToolRefusal(
          'bad_request',
          'Pass both lockId and leaseToken from xenon_acquire_device, or neither.',
        );
      }
      const app = flatCapabilities(args.capabilities);
      if ('alwaysMatch' in app || 'firstMatch' in app) {
        throw new ToolRefusal(
          'bad_request',
          'capabilities takes one flat object of capabilities (what goes inside alwaysMatch), ' +
            'not { alwaysMatch, firstMatch }.',
        );
      }
      const lease = leaseOfArgs(args, app);
      let leaseCaps: Record<string, unknown> = {};
      if (lease) {
        const answer = await sdkLeases
          .get(principal.orgId, lease.lockId, lease.leaseToken)
          .catch(refusalOf);
        if (answer.status !== 'granted') {
          throw new ToolRefusal(
            'lease_waiting',
            'The lease is still waiting for its device. Try again once it has one.',
          );
        }
        // The lease is named by id; its token stays out of the session's capabilities.
        const { 'xe:options': _options, ...rest } = answer.body.members[0].appiumCapabilities;
        leaseCaps = rest;
      }
      const { alwaysMatch, ignored } = merge(app, leaseCaps);

      const via = mintedVia(principal, deps.bootstrapKeySet);
      if (!via) {
        throw new ToolRefusal(
          'unsupported_credential',
          'Connect with an API key or an OAuth sign-in to start sessions through this tool.',
        );
      }
      const left = principal.credentialExpiresAt
        ? principal.credentialExpiresAt - Date.now()
        : WEBDRIVER_TOKEN_TTL_MS;
      if (left <= 0) throw new ToolRefusal('unauthenticated', 'Your credential has expired.');
      const { token, claims } = deps.tokens.mintWebDriver(
        principal,
        via,
        Math.min(WEBDRIVER_TOKEN_TTL_MS, left),
      );
      const url = new URL(caller.origin);
      url.username = 'xenon-session';
      url.password = token;
      url.pathname = '/wd/hub';
      url.search = '';
      url.hash = '';
      return {
        remoteServerUrl: url.href,
        capabilities: { alwaysMatch, firstMatch: [{}] },
        expiresAt: claims.exp,
        ...(ignored.length > 0 && { ignored }),
      };
    },
  };

  const tools = [
    labInfo,
    listDevices,
    acquireDevice,
    releaseDevice,
    extendDevice,
    sessionCapabilities,
    ...(deps.automation ? [executeScriptTool(db, deps.automation)] : []),
    ...recordingTools(db, deps.recording),
    ...(deps.apps ? [listAppsTool(deps.apps)] : []),
    // Before the healing check below: a report only lists fewer heals without healing.
    ...(deps.reports ? reportTools(deps.reports) : []),
  ];
  const healing = deps.healing;
  if (!healing) return tools;

  const healingEvents: McpTool = {
    name: 'xenon_healing_events',
    permission: 'devices:read',
    description:
      'What self-healing answered in one session: each find whose locator no longer matched and ' +
      'the element the lab used instead. Returns [{selector,tier,healedSelector,confidence,' +
      'isSuccess,createdAt}]. Fix the locators it lists: a healed find is a test that will break.',
    params: z.object({
      authToken: AUTH_TOKEN,
      sessionId: z.string().describe("The lab's session id (X-Xenon-Session-Id)."),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    async run(args, { principal }) {
      if (
        !(await healing.hasSession(principal.orgId, args.sessionId)) ||
        (await new TeamVisibility(db).sessionHidden(principal, args.sessionId))
      ) {
        throw new ToolRefusal('not_found', `Session with id ${args.sessionId} not found`);
      }
      const { events } = await healing.events(principal.orgId, {
        sessionId: args.sessionId,
        limit: 200,
      });
      return events.map((e: any) => ({
        selector: e.originalSelector,
        strategy: e.originalStrategy,
        tier: e.tier,
        healedSelector: e.healedSelector,
        confidence: e.confidence,
        isSuccess: e.isSuccess,
        createdAt: e.createdAt,
      }));
    },
  };

  const selectorHealth: McpTool = {
    name: 'xenon_selector_health',
    permission: 'devices:read',
    description:
      'Locators that self-healed in the last year, most healed first: how often, the locator they ' +
      'healed to most (suggestedRewrite, an XPath, or null when it only healed to places on the ' +
      'screen by OCR or Visual AI) and what the team decided (state). Filter by selector ' +
      'text or appId (an Android package or iOS bundle id).',
    params: z.object({
      authToken: AUTH_TOKEN,
      appId: z.string().optional().describe('Only this app: an Android package or iOS bundle id.'),
      selector: z.string().optional().describe('Only selectors containing this text.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('At most this many; 50 when left out.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    async run(args, { principal }) {
      // Heals on devices hidden from the caller (team pools, ADR-0038) are left out.
      const hidden = db ? await new TeamVisibility(db).hiddenUdids(principal) : [];
      return healing.selectorHealth(
        principal.orgId,
        { appId: args.appId, selector: args.selector, limit: args.limit },
        hidden,
      );
    },
  };

  return [...tools, healingEvents, selectorHealth];
}

const APPS_DEFAULT = 20;
const APPS_MAX = 50;

const isLibraryError = (err: unknown): err is AppLibraryError =>
  err instanceof Error && err.name === 'AppLibraryError' && typeof (err as any).code === 'string';

/**
 * One library build as an agent needs it: what it is, and the reference that installs it in a
 * session. Checksums, the stored file and the uploader are the dashboard's, not an agent's.
 */
function agentAppView(app: AppView, now: number) {
  const profile =
    app.signing && app.signing.platform === 'ios' && 'profile' in app.signing
      ? app.signing.profile
      : null;
  const ends = profile ? Date.parse(profile.expiresAt) : NaN;
  return {
    appId: app.id,
    app: `xenon://${app.id}`,
    name: app.name,
    platform: app.platform,
    packageId: app.packageId,
    version: app.version,
    buildNumber: app.buildNumber,
    buildTarget: app.buildTarget,
    uploadedAt: app.createdAt,
    teamId: app.teamId,
    // A session with an expired profile's build is refused before any phone is leased, and one
    // limited to listed phones goes only to those. The phones themselves are not named: the list
    // may hold phones a team pool hides from the caller.
    ...(profile && {
      profile: {
        kind: profile.kind,
        expiresAt: profile.expiresAt,
        // null: an expiry that does not read as a time, which the lab cannot judge either.
        expired: Number.isNaN(ends) ? null : ends <= now,
        anyDevice: profile.devices === 'all',
      },
    }),
  };
}

/**
 * `xenon_list_apps`: the organisation's library builds the caller may see (a team's only to its
 * members, ADR-0038), newest first, so an agent can test its own app by naming it in
 * `appium:app` (ADR-0060). Reading only; uploads stay with the CLI and the dashboard.
 */
function listAppsTool(apps: NonNullable<McpToolDeps['apps']>): McpTool {
  return {
    name: 'xenon_list_apps',
    // What the library's own list and a session that installs a build both ask.
    permission: 'artifacts:read',
    description:
      "The builds in this lab's app library, newest first: the apps you can test. Returns " +
      '{apps, truncated}; each app is {appId, app, name, platform, packageId, version, ' +
      'buildNumber, buildTarget, uploadedAt, teamId, profile?}. To test one, put its app value ' +
      '(xenon://<appId>) as "appium:app" in the capabilities you give xenon_session_capabilities, ' +
      'with its platformName: the lab installs that build on the phone before the session starts. ' +
      'buildTarget simulator installs only on an iOS simulator, device only on a real phone. ' +
      'profile (iPhone builds) says when its provisioning profile ends (an expired one is ' +
      'refused) and anyDevice: when false, it installs only on the phones its profile lists, so ' +
      'lease none and let the lab pick one, or expect a leased phone outside the list to be refused. ' +
      `At most ${APPS_MAX} (${APPS_DEFAULT} when limit is left out); truncated when there are ` +
      'more: narrow by platform or packageId. Builds are uploaded with `xenon apps upload` or on ' +
      'the dashboard, not here.',
    params: z.object({
      authToken: AUTH_TOKEN,
      platform: z.enum(['android', 'ios']).optional().describe('Only builds for this platform.'),
      packageId: z
        .string()
        .min(1)
        .optional()
        .describe('Only builds of this app: its Android package or iOS bundle id, exactly.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(APPS_MAX)
        .optional()
        .describe(`At most this many, newest first; ${APPS_DEFAULT} when left out.`),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    async run(args, { principal }) {
      const limit: number = args.limit ?? APPS_DEFAULT;
      let rows: AppView[];
      try {
        // One more than shown, to know whether there are more.
        rows = await apps.list(
          principal.orgId,
          {
            ...(args.platform !== undefined && { platform: args.platform }),
            ...(args.packageId !== undefined && { packageId: args.packageId }),
            limit: limit + 1,
          },
          principal,
        );
      } catch (err) {
        if (isLibraryError(err)) throw new ToolRefusal(err.code, err.message);
        throw err;
      }
      const now = Date.now();
      return {
        apps: rows.slice(0, limit).map((row) => agentAppView(row, now)),
        truncated: rows.length > limit,
      };
    },
  };
}

/** How a run went, for an agent that ran a suite itself: one build, then each failed session. */
function reportTools(readers: ReportReaders): McpTool[] {
  const build: McpTool = {
    name: 'xenon_build_report',
    // Run results, so what an agent consented to read them with: not `devices:read`.
    permission: 'artifacts:read',
    description:
      'How one build (a suite run, named by its xenon:build capability, matched exactly) went. ' +
      'Returns {build,totals,running,complete,devices,sessions,truncated,failuresTruncated,tests}. ' +
      'complete means only that no session is running now (also between two tests and while others ' +
      'wait for a device), not that the suite has finished. A session that never got a device (such ' +
      "as one that timed out in the queue) is not counted, so compare with the test runner's own " +
      'result. Each session status is passed, failed, running or other. sessions are newest first, at most ' +
      `${SESSIONS_MAX} (truncated when there are more); failure {reason,category,likelyCause} is ` +
      `given for the ${FAILURE_DETAIL_MAX} newest failed ones (failuresTruncated when there are ` +
      'more), with crash and ANR counts. tests is null unless the suite named its tests ' +
      '(xenon:testCase, xenon:startTest or an uploaded JUnit report); else ' +
      '{total,passed,failed,skipped,notRun,running,unknown,flaky,failedIds,failedIdsTruncated}, ' +
      'one per test id and variant by its newest attempt (notRun: asked for a device and never ' +
      'got one; unknown: ran with no verdict; flaky: an attempt failed and a later one passed), and the ids ' +
      `of failed tests (at most ${FAILED_TESTS_MAX}, ids only). Errors: not_found.`,
    params: z.object({
      authToken: AUTH_TOKEN,
      // As long as a report returns text; a session's xenon:build is stored at any length.
      build: z
        .string()
        .min(1)
        .max(TEXT_MAX)
        .describe('The build name, exactly as the suite sent it.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    run: (args, { principal }) => buildReport(readers, principal, args.build),
  };

  const session: McpTool = {
    name: 'xenon_session_report',
    // The only gate on the report's crashes: the builder returns them to whoever it is asked by.
    permission: 'artifacts:read',
    description:
      "One session's detail: status (passed, failed, running or other; for a person's take " +
      'control on the dashboard, origin manual, only running or ended: not a test run), why it ' +
      'failed, firstFailure (the first failed command or ' +
      "the test's failed verdict, which may be an expected miss such as a client polling for an " +
      'element, so check recent and failure too), ' +
      `the last ${RECENT_COMMANDS} commands (timelineTruncated when the timeline filled up and ` +
      'later ones are missing), app crashes and ANRs, healed locators (the newest ' +
      `${HEALS_MAX}; healsTruncated when there are more) and the ids of its artifacts (the ` +
      `newest ${ARTIFACTS_MAX}, artifactsTruncated when there are more; open them on the ` +
      'dashboard, no URLs are given). Long text is cut. Errors: not_found.',
    params: z.object({
      authToken: AUTH_TOKEN,
      sessionId: z.string().describe("The lab's session id, as xenon_build_report lists it."),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
    run: (args, { principal }) => sessionReport(readers, principal, args.sessionId),
  };

  return [build, session];
}

/** Only scripts under Xenon's prefix are looked at; anything else is refused unread. */
const XE_PREFIX = /^\s*(xe|xenon)\s*:/;

export const EXECUTE_DESCRIPTION =
  'Run a Xenon hub command (xe:/xenon: prefix) as executeScript on an Appium session you own. ' +
  'Only the commands below, which the lab answers itself; any other script is refused and ' +
  'nothing is sent to the phone. sessionId is required: the id of the Appium session (the one ' +
  "appium-mcp created with xenon_session_capabilities' URL and capabilities), not the lab's " +
  "X-Xenon-Session-Id. Returns {script, value} where value is the command's result. Available " +
  'commands (xe: and xenon: are interchangeable):\n' +
  '  Session metadata: xe:setSessionName "<name>"|{name}; ' +
  'xe:setSessionStatus {status:"success"|"passed"|"failed",reason?}; ' +
  'xe:debug "<msg>"|{message}; xe:captureEvidence "<reason>"|{reason?,label?}; ' +
  'xe:addTag "<tag>"|{tag}.\n' +
  '  Timeline and recording: xenon:step "<name>"|{name,screenshot?}; ' +
  'xenon:status {status:"passed"|"failed",reason?}; xenon:bookmark "<label>"|{label,note?}; xenon:startRecording; xenon:stopRecording.\n' +
  '  Tests inside the session: xenon:startTest "<test id>"|{testCase,suite?,role?,variant?}; ' +
  'xenon:endTest "passed"|"failed"|"skipped"|{status,message?}. A test that ends failed fails ' +
  'the session unless xenon:status set its verdict.\n' +
  '  Network profile: xe:setNetworkProfile {profile:"Normal"|"4G"|"3G"|"Edge"|"Offline"}; ' +
  'xe:getNetworkProfile (no args); ' +
  'xenon:setAirplaneMode {enabled:true|false} (Android 11 or later over USB).\n' +
  '  Network (the session must have asked for capture, xe:interceptor): ' +
  'xe:addMock {match:{url,method?},respondWith?...}; xe:removeMock {id}; xe:clearMocks; ' +
  'xe:getMocks; xe:getRequests; xe:exportHar.\n' +
  '  On-screen text (OCR in the lab, no setup): xe:omniClick {text,index?}; ' +
  'xe:smartTap {text}|{icon}; xe:uiInventory {maxItems?}; xe:uiScanExport (as uiInventory); ' +
  'xe:analyzeScreen; xe:omniScan (as analyzeScreen).\n' +
  "  AI vision (only when the lab's organisation has an AI provider and sends screenshots; " +
  'otherwise unsupported operation, never a guess): xe:visualTap {icon}|{description}; ' +
  'xe:smartTap {icon}; xe:assertVisualState "<condition>"|{instruction}; xe:analyzeScreen ' +
  'adds a description.\n' +
  '  Performance: xenon:assertPerformance {appCpu:{max:80},appMemMb:{p95:400},...} (or the ' +
  "session's xenon:performanceThresholds) fails while the test runs when a limit is passed.\n" +
  '  Autowait: xe:setAutowaitProperties {enabled?,timeoutMs?,intervalMs?,excludeEnabledCheck?}; xe:getAutowaitProperties.\n' +
  'Errors: bad_request (not one of these commands); not_found (no such session of yours); ' +
  "otherwise the command's own WebDriver error.";

/**
 * `xenon_execute_script` (docs/adr/0030), with the plugin's name, arguments and answer. Only a
 * command the Hub answers itself is run (`XENON_SCRIPT_KINDS`: vision, autowait and
 * `assertPerformance` included): anything else under the prefix would go on to Appium, where
 * `xe: document.title` in a webview is JavaScript, which this tool must never run. Any other
 * name is refused rather than forwarded.
 */
function executeScriptTool(db: any, automation: NonNullable<McpToolDeps['automation']>): McpTool {
  const unknownSession = (id: string) =>
    new ToolRefusal('not_found', `Session with id ${id} not found`);
  return {
    name: 'xenon_execute_script',
    // What `/wd/hub` asks of a command (webdriver.router.ts).
    permission: 'sessions:create',
    description: EXECUTE_DESCRIPTION,
    params: z.object({
      authToken: AUTH_TOKEN,
      script: z
        .string()
        .describe(
          'One command from the list in this tool\'s description, named alone: "xe:setSessionName".',
        ),
      args: z
        .unknown()
        .optional()
        .describe(
          "The command's one argument, an object or a string as the list shows it. Leave it out for a command with no arguments.",
        ),
      sessionId: z.string().min(1).describe('The id of an Appium session you own on this lab.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(args, { principal }) {
      const script: string = args.script;
      if (!XE_PREFIX.test(script)) {
        throw new ToolRefusal(
          'bad_request',
          `script must start with "xe:" or "xenon:" (got: ${JSON.stringify(script).slice(0, 200)})`,
        );
      }
      const kind = xenonScriptKind(script);
      if (!kind) {
        throw new ToolRefusal(
          'bad_request',
          `Unknown Xenon command "${script.trim().slice(0, 200)}". This lab's execute commands ` +
            `are: ${XENON_SCRIPT_KINDS.join(', ')}. Name one alone after its prefix, such as ` +
            'xe:setSessionName.',
        );
      }
      // Recording through MCP is the caller's own sessions only (ADR-0048), as for the two
      // recording tools, though `/wd/hub` lets an admin record a colleague's session.
      if (kind === 'startRecording' || kind === 'stopRecording') {
        const active = automation.activeSessions?.().find((s) => s.appiumId === args.sessionId);
        if (!active || !(await isOwnSession(db, principal, active.sessionId))) {
          throw unknownSession(args.sessionId);
        }
      }
      const reply = await automation.command(
        principal,
        'POST',
        args.sessionId,
        '/execute/sync',
        JSON.stringify({ script, args: args.args === undefined ? [] : [args.args] }),
      );
      let value: any;
      try {
        value = JSON.parse(reply.body)?.value;
      } catch {
        value = undefined;
      }
      if (reply.status < 400) return { script, value: value ?? null };

      const error = isObject(value) && typeof value.error === 'string' ? value.error : undefined;
      const message =
        isObject(value) && typeof value.message === 'string'
          ? value.message
          : `The command failed with status ${reply.status}.`;
      // Someone else's session reads as one that does not exist, as in the plugin; `/wd/hub`
      // itself answers 403 there.
      if (error === 'invalid session id' || message === SESSION_OWNED_BY_ANOTHER) {
        throw unknownSession(args.sessionId);
      }
      throw new ToolRefusal(error ?? `http_${reply.status}`, message);
    },
  };
}

/**
 * The recording tools (docs/adr/0048), with the plugin's names, arguments and answers. The
 * plugin records phones; here a recording belongs to a session (ADR-0037), so each udid names
 * the caller's own Appium session running on that phone, and `groupId` lists those sessions.
 * Starting and stopping go through `RecordingControl`, as the REST route does.
 */
const MAX_RECORDED_SESSIONS = 16;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

function recordingRefusal(err: unknown): never {
  if (err instanceof RecordingControlError) {
    // Someone else's session reads as none, as for the other session tools.
    if (err.code === 'forbidden' || err.code === 'unknown_session') {
      throw new ToolRefusal('no_session', 'No session of yours runs on that phone.');
    }
    throw new ToolRefusal(err.code, err.message);
  }
  throw err;
}

/**
 * The caller started `sessionId` themselves. Both recording tools ask this, even for an admin:
 * ADR-0048 has them record the caller's own sessions, and an agent must not start or stop
 * someone else's run by naming its phone or session. The REST route keeps the admin rule.
 */
async function isOwnSession(db: any, principal: Principal, sessionId: string): Promise<boolean> {
  const owner = await db.sessionRequest.findFirst({
    where: { id: sessionId, organizationId: principal.orgId },
    select: { createdByType: true, createdById: true },
  });
  return owner?.createdByType === principal.actor.type && owner?.createdById === principal.actor.id;
}

function recordingTools(db: any, control: McpToolDeps['recording']): [McpTool, McpTool] {
  const startRecording: McpTool = {
    name: 'xenon_start_recording',
    permission: 'devices:control',
    description:
      'Start recording one or more phones you are running an Appium session on (start one ' +
      'with xenon_session_capabilities first). Params: udids (non-empty array; each entry is a ' +
      'device UDID, or { udid, host } when two servers have a phone with that UDID). The ' +
      'recording belongs to your session on each phone and stops at xenon_stop_recording or ' +
      'when the session ends. Returns {groupId, sessions}. Starting a phone already being ' +
      'recorded changes nothing. Errors: no_session (no session of yours runs on that phone), ' +
      'ambiguous_phone, unknown_device, unsupported (its Node cannot record mid-session).',
    params: z.object({
      authToken: AUTH_TOKEN,
      udids: z
        .array(z.union([z.string(), z.object({ udid: z.string(), host: z.string() })]))
        .min(1)
        .max(MAX_RECORDED_SESSIONS)
        .describe(
          'The phones to record, at least one: each a udid, or { udid, host } when two servers have a phone with that udid.',
        ),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(args, { principal }) {
      if (!control) throw new ToolRefusal('unsupported', 'This lab does not record on demand.');
      const devices = await devicesOf(db, principal);
      // Every phone is resolved before any starts, so a bad one starts nothing.
      const targets: { udid: string; sessionId: string }[] = [];
      for (const entry of args.udids as (string | { udid: string; host: string })[]) {
        const udid = typeof entry === 'string' ? entry : entry.udid;
        const host = typeof entry === 'string' ? null : entry.host;
        const found = devices.filter((d) => d.udid === udid && (host === null || d.host === host));
        if (found.length === 0) {
          throw new ToolRefusal('unknown_device', `No phone ${udid} in this lab.`);
        }
        if (found.length > 1) {
          throw new ToolRefusal(
            'ambiguous_phone',
            `Several servers have a phone ${udid}: ${found.map((d) => d.host).join(', ')}. ` +
              'Pass { udid, host } with one of them.',
          );
        }
        const sessionId = found[0]!.sessionId;
        if (!sessionId || !(await isOwnSession(db, principal, sessionId))) {
          throw new ToolRefusal(
            'no_session',
            `No session of yours runs on ${udid}. Start an Appium session on it ` +
              '(xenon_session_capabilities), then record it.',
          );
        }
        targets.push({ udid, sessionId });
      }
      // All at once: a start answers once that phone's capture runs (an iPhone's takes about
      // 6 s), so one after another would start the phones' recordings seconds apart.
      const answers = await Promise.allSettled(
        targets.map(({ sessionId }) => control.start({ principal }, sessionId, 'mcp')),
      );
      const refused = answers.find((a) => a.status === 'rejected');
      if (refused) recordingRefusal((refused as PromiseRejectedResult).reason);
      const sessions = targets.map(({ udid, sessionId }, i) => ({
        udid,
        sessionId,
        state: (answers[i] as PromiseFulfilledResult<{ state: string }>).value.state,
      }));
      return { groupId: sessions.map((s) => s.sessionId).join(','), sessions };
    },
  };

  const stopRecording: McpTool = {
    name: 'xenon_stop_recording',
    permission: 'devices:control',
    description:
      'Stop recording for a group (identified by groupId, as xenon_start_recording answered) ' +
      'and get where the proof bundle is. Params: groupId. Returns {proofBundleUrl, sessions}: ' +
      "the first session's proof bundle ZIP (and each session's in sessions), fetched with " +
      'POST and your own API key; the parts are uploaded within moments of the stop. Stopping ' +
      'what is not recording changes nothing. Errors: no_session (a session in the group is ' +
      'not one of yours).',
    params: z.object({
      authToken: AUTH_TOKEN,
      groupId: z.string().describe('The groupId xenon_start_recording answered.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run(args, { principal, origin }) {
      if (!control) throw new ToolRefusal('unsupported', 'This lab does not record on demand.');
      const ids = String(args.groupId).split(',');
      if (ids.length > MAX_RECORDED_SESSIONS || !ids.every((id) => SESSION_ID.test(id))) {
        throw new ToolRefusal('bad_request', 'groupId is not one xenon_start_recording answered.');
      }
      // Every session is checked before any stops, so a group naming another's stops nothing.
      for (const sessionId of ids) {
        if (!(await isOwnSession(db, principal, sessionId))) {
          throw new ToolRefusal('no_session', `No session of yours is ${sessionId}.`);
        }
      }
      const sessions: { sessionId: string; state: string; proofBundleUrl: string }[] = [];
      for (const sessionId of ids) {
        try {
          const answer = await control.stop({ principal }, sessionId, 'mcp');
          sessions.push({
            sessionId,
            state: answer.state,
            proofBundleUrl: `${origin}/xenon/api/v1/sessions/${sessionId}/proof-bundle`,
          });
        } catch (err) {
          recordingRefusal(err);
        }
      }
      return { proofBundleUrl: sessions[0]!.proofBundleUrl, sessions };
    },
  };
  return [startRecording, stopRecording];
}

/** The `capabilities` argument as an object; a JSON string of one is read as that object. */
function flatCapabilities(given: unknown): Record<string, unknown> {
  if (given === undefined) return {};
  if (isObject(given)) return given;
  if (typeof given === 'string') {
    try {
      const parsed = JSON.parse(given);
      if (isObject(parsed)) return parsed;
    } catch {
      // Answered below.
    }
  }
  throw new ToolRefusal(
    'bad_request',
    'capabilities must be one flat object of capabilities, or that object as a JSON string.',
  );
}

/**
 * The lease the session is for: the arguments, else the ones in the caller's own capabilities
 * (an agent may pass xenon_acquire_device's appiumCapabilities and nothing else).
 */
function leaseOfArgs(
  args: { lockId?: string; leaseToken?: string },
  app: Record<string, unknown>,
): { lockId: string; leaseToken: string } | null {
  if (args.lockId && args.leaseToken) return { lockId: args.lockId, leaseToken: args.leaseToken };
  const options = isObject(app['xe:options']) ? app['xe:options'] : {};
  const lockId = typeof options.leaseId === 'string' && options.leaseId ? options.leaseId : null;
  const token =
    typeof options.leaseToken === 'string' && options.leaseToken ? options.leaseToken : null;
  if (lockId && token) return { lockId, leaseToken: token };
  if (lockId || token || app['xenon:lease'] !== undefined) {
    throw new ToolRefusal(
      'bad_request',
      "capabilities name a lease without its token. Pass the lease's lockId and leaseToken " +
        'from xenon_acquire_device as arguments.',
    );
  }
  return null;
}

/**
 * The caller's capabilities under the lease's: the lease's win, and Xenon's option fields that
 * say whose session it is or which lease are dropped from the caller's. Names only in `ignored`:
 * a dropped field may be a secret.
 */
function merge(
  app: Record<string, unknown>,
  lease: Record<string, unknown>,
): { alwaysMatch: Record<string, unknown>; ignored: string[] } {
  const ignored = new Set<string>();
  const alwaysMatch: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(app)) {
    if (value === undefined) continue;
    if (LAB_CAPABILITIES.includes(name)) {
      ignored.add(name);
      continue;
    }
    if (name === 'xe:options' || name === 'xenon:options') {
      if (!isObject(value)) {
        ignored.add(name);
        continue;
      }
      const kept: Record<string, unknown> = {};
      for (const [field, v] of Object.entries(value)) {
        if (LAB_OPTION_FIELDS.includes(field)) ignored.add(`${name}.${field}`);
        else kept[field] = v;
      }
      if (Object.keys(kept).length) alwaysMatch[name] = kept;
      continue;
    }
    alwaysMatch[name] = value;
  }
  for (const [name, value] of Object.entries(lease)) {
    if (name in alwaysMatch && !same(alwaysMatch[name], value)) ignored.add(name);
    alwaysMatch[name] = value;
  }
  return { alwaysMatch, ignored: [...ignored].sort() };
}

function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The `instructions` answered to `initialize`: the tools' order, naming only those served. */
export function instructionsFor(tools: readonly McpTool[]): string {
  const has = (name: string) => tools.some((t) => t.name === name);
  const lines = [
    'Xenon is a lab of real phones. These tools find a phone and say how to start an Appium session on it; another MCP server (appium-mcp) drives the phone.',
  ];
  const steps: string[] = [];
  if (has('xenon_lab_info')) {
    steps.push("xenon_lab_info: the lab's version, who you are and the permissions you hold.");
  }
  if (has('xenon_list_devices')) {
    steps.push(
      'xenon_list_devices: pick a phone. A phone is its udid and, when two servers have that udid, its host.',
    );
  }
  if (has('xenon_acquire_device')) {
    steps.push(
      'xenon_acquire_device: lease the phone when a specific one matters. Keep its udid, lockId and leaseToken. Without a lease the lab picks any free phone that matches the capabilities.',
    );
  }
  if (has('xenon_list_apps')) {
    steps.push(
      'xenon_list_apps: find the build of the app to test. Name it to xenon_session_capabilities as "appium:app": "xenon://<appId>" with its platformName, and the lab installs it on the phone. Skip this for an app already on the phone (name its package or bundle id instead).',
    );
  }
  if (has('xenon_session_capabilities')) {
    steps.push(
      "xenon_session_capabilities: with the lease's lockId and leaseToken (or neither), and your app's own capabilities in `capabilities`. Pass the remoteServerUrl and capabilities it answers to appium-mcp's appium_session_management (action create) unchanged. Ask again for each new session.",
    );
    steps.push(
      'Drive the phone with appium-mcp, passing the sessionId on every call. A first session on a phone can take 30 to 90 seconds; if the create times out, list the phones before trying again.',
    );
  }
  const finish = [
    has('xenon_session_capabilities') ? 'delete the Appium session' : null,
    has('xenon_release_device') ? 'release the lease with xenon_release_device' : null,
  ].filter((s): s is string => s !== null);
  if (finish.length) steps.push(`When done, also after a failure: ${finish.join(', then ')}.`);
  if (steps.length) lines.push('Order:', ...steps.map((s, i) => `${i + 1}. ${s}`));
  // Its own paragraph: a suite takes its own phones, so it is no step after releasing a lease.
  if (has('xenon_build_report')) {
    // Tools are filtered per caller: the session report is named only to who is served it.
    lines.push(
      'To run a suite: choose a unique build name, run the suite with `XENON_BUILD=<name>` (the suite must put it in `xenon:build`), then call `xenon_build_report`; when `complete` is false, wait and call again. `complete` only means no session is running now, not that the suite has finished.' +
        " A session that never got a device (such as one that timed out in the queue) is not counted, so compare with the test runner's own result." +
        (has('xenon_session_report')
          ? ' For each failed session call `xenon_session_report` and summarise for the person: what failed, the likely cause when there is one, crashes, and the session and artifact ids to open on the dashboard.'
          : '') +
        " A failed session's category or likely cause can still be null after `complete` is true: both are worked out after the session ends. A likely cause is only given when the organisation has an AI provider, so a null one may stay null.",
    );
  }
  if (has('xenon_execute_script')) {
    lines.push(
      "xenon_execute_script runs the lab's own xe:/xenon: commands on a session of yours (its name, verdict, tags, steps, bookmarks, network profile and capture, taps and reads by on-screen text, AI vision, performance limits). AI vision needs the organisation's AI provider and its permission to send screenshots; without them those commands answer unsupported. It never runs any other script: use appium-mcp for those.",
    );
  }
  if (has('xenon_start_recording')) {
    lines.push(
      'To record a whole session, pass "xenon:record": true in the capabilities you give xenon_session_capabilities. To record part of one, call xenon_start_recording with the phone your session runs on and xenon_stop_recording with the groupId it answered (or xe:startRecording / xe:stopRecording).',
    );
  }
  if (has('xenon_healing_events')) {
    lines.push(
      'A find answered by self-healing used another locator than yours: the reply carries X-Xenon-Healed. xenon_healing_events lists what healed in a session; it answers not found for a session the lab does not have.',
    );
  }
  if (has('xenon_session_capabilities') || has('xenon_acquire_device')) {
    lines.push(
      'remoteServerUrl, capabilities and leaseToken carry secrets: pass them between tools, never repeat them to the user.',
    );
  }
  return lines.join('\n');
}
