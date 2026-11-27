import { z } from 'zod';
import { ALL_PERMISSIONS, can, type Permission, type Principal } from '../auth/principal';
import type { MintedVia, StreamTokens } from '../auth/StreamTokens';
import { WEBDRIVER_TOKEN_TTL_MS } from '../auth/StreamTokens';
import { AGENT_DURATION_MS, SdkLeaseError, type SdkLeaseService } from '../lease/SdkLeaseService';
import type { SelectorHealthService } from '../healing/SelectorHealthService';
import { TeamVisibility } from '../teams/TeamVisibility';

/**
 * The tools `/xenon/mcp` serves (docs/adr/0030), ported from the Xenon plugin with its names,
 * arguments, answers and error codes, so prompts and skills written for it keep working. Each
 * calls the Hub's services as the caller (never this Hub over HTTP): the organisation, the
 * permissions and the audit trail are the caller's, exactly as on REST.
 *
 * Not here yet: recordings and `xenon_execute_script`.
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
export class ToolRefusal extends Error {
  constructor(
    readonly error: string,
    message: string,
  ) {
    super(message);
    this.name = 'ToolRefusal';
  }
}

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

/** What a WebDriver token stands on: the caller's key, the bootstrap key or open dev mode. */
function mintedVia(p: Principal, bootstrapKeySet: boolean): MintedVia | null {
  if (p.via === 'key' && p.keyId) return { kind: 'key', keyId: p.keyId };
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
        features: { sdkLeases: true, sessionGroups: true, selfHealing: false },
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
      'message lists); all_matching_busy (the device is in use).',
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
          },
          { agent: true },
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
      'each new session.',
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
          'Connect with an API key to start sessions through this tool.',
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
      'healed to most (suggestedRewrite) and what the team decided (state). Filter by selector ' +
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
      return healing.selectorHealth(principal.orgId, {
        appId: args.appId,
        selector: args.selector,
        limit: args.limit,
      });
    },
  };

  return [...tools, healingEvents, selectorHealth];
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
