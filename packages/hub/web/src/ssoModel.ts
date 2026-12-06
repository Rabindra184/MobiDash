// Microsoft Entra single sign-on as the dashboard sees it (docs/adr, `sso/` on the Hub). No React
// and no network here, so the rules can be tested on their own (test/dashboard/web-sso.spec.ts).

/** Why the Hub sent someone to `#/sso-denied`; the Hub's `DeniedReason`, kept in step by a test. */
export type DeniedReason =
  | 'unavailable'
  | 'cancelled'
  | 'bad_state'
  | 'bad_token'
  | 'wrong_tenant'
  | 'no_role'
  | 'no_email'
  | 'email_taken'
  | 'user_disabled'
  | 'ip_not_allowed';

export const DENIED_REASONS: readonly DeniedReason[] = [
  'unavailable',
  'cancelled',
  'bad_state',
  'bad_token',
  'wrong_tenant',
  'no_role',
  'no_email',
  'email_taken',
  'user_disabled',
  'ip_not_allowed',
];

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The provider's own name, or null for none and for the placeholder. */
export const namedProvider = (label: string | null | undefined): string | null =>
  label && label !== 'single sign-on' ? label : null;

/** How the sign-in pages name the provider, and the directory an administrator manages. */
function providerNames(provider: string | null | undefined) {
  // An unnamed provider is labelled "single sign-on" (the Hub's and the settings page's
  // placeholder), which is not a name to put in these sentences.
  const name = namedProvider(provider) ?? 'your identity provider';
  return { name, Name: capital(name), directory: name === 'Microsoft' ? 'Microsoft Entra' : name };
}

const denied = (provider: string | null | undefined): Record<DeniedReason, string> => {
  const { name, Name, directory } = providerNames(provider);
  return {
    unavailable: `Sign-in with ${name} is not available right now. Try again in a moment, or sign in with your email and password if you have one.`,
    cancelled: `Sign-in with ${name} was cancelled. Start again when you are ready.`,
    bad_state:
      'This sign-in link has expired or was opened in a different browser. Start again from the Xenon sign-in page.',
    bad_token: `${Name} sent an answer Xenon could not accept. Start again; if it keeps happening, ask your administrator to check the SSO settings.`,
    wrong_tenant:
      'This account belongs to a different organisation or provider than the one Xenon is set up for. Sign in with your work account.',
    no_role: `You don't have a Xenon role in ${directory}. Ask your administrator to assign you one.`,
    no_email: `${Name} did not share an email address for this account, so Xenon cannot tell who you are. Ask your administrator to add one to your ${directory} profile.`,
    email_taken: 'An account with this email already exists. Ask your administrator to resolve it.',
    user_disabled: 'Your Xenon account is disabled. Ask your administrator to turn it back on.',
    ip_not_allowed:
      'Your organisation does not allow sign-in from this network. Connect from an allowed network, or ask your administrator.',
  };
};

/** A plain sentence for a person who was turned away; unknown codes read as "unavailable". */
export function deniedMessage(reason: DeniedReason, provider?: string | null): string {
  const all = denied(provider);
  return all[reason] ?? all.unavailable;
}

/** What a test sign-in found, as a sentence. Nobody is signed in by a test. */
export function testResultNote(
  route: { role: string; email: 'ok' | 'missing' | 'taken' },
  provider?: string | null,
): string {
  const { name, Name, directory } = providerNames(provider);
  if (route.role === 'none') {
    return `${Name} signed you in, but you don't hold any of the Xenon roles in ${directory}, so nobody could sign in with these settings. Assign yourself a role, check the role names in the settings, and test again.`;
  }
  if (route.email === 'missing') {
    return `${Name} signed you in, but it sent no email address (or a user name that looks like one), so a first sign-in would be turned away. Add the email claim in ${directory} and test again.`;
  }
  if (route.email === 'taken') {
    return `${Name} signed you in, but a local account already uses your address, so a first sign-in would be turned away. Change that local account's address (xenon-hub admin set-email) and test again.`;
  }
  return `${Name} signed you in and Xenon read your role. Nobody was signed in by this test.`;
}

/** Where a tab keeps the provider's name across the redirect (the Hub's answer names none). */
const SSO_PROVIDER = 'xenon.ssoProvider';

export function rememberSsoProvider(
  store: { setItem(key: string, value: string): void } | null,
  label: string,
): void {
  try {
    store?.setItem(SSO_PROVIDER, label);
  } catch {
    /* storage off: the result page says "your identity provider" */
  }
}

export function recalledSsoProvider(
  store: { getItem(key: string): string | null } | null,
): string | null {
  try {
    return store?.getItem(SSO_PROVIDER) || null;
  } catch {
    return null;
  }
}

export const isDeniedReason = (v: unknown): v is DeniedReason =>
  typeof v === 'string' && (DENIED_REASONS as readonly string[]).includes(v);

const CODES: Record<string, string> = {
  not_https:
    'Single sign-on needs this Hub to be reached over HTTPS: its public address (XENON_PUBLIC_URL) must start with https://.',
  bad_tenant: 'The tenant ID is not a valid directory (tenant) ID. It is a GUID.',
  bad_issuer:
    "The issuer is not usable: it must be the https:// address your provider's discovery document names exactly, and that document must say the same.",
  tenant_taken: 'Another organisation on this Hub already uses this Microsoft tenant.',
  not_tested: 'Run a successful test sign-in with the saved settings before you turn SSO on.',
  no_break_glass:
    'Mark at least one active organisation admin as break-glass (Organisation, Members) first, so someone can still sign in with a password.',
  discovery_failed:
    'Microsoft could not be reached with this tenant ID. Check it, and that this Hub can reach login.microsoftonline.com.',
  bad_input: 'Some of these settings are not accepted. Check the highlighted values and try again.',
  secrets_unavailable:
    'This Hub cannot store a client secret: its operator must set XENON_SECRETS_KEY and restart it.',
  not_configured: 'Save the settings first.',
  bad_state:
    'A test sign-in needs a signed-in browser session, not an API key. Sign in with your email and password.',
};

/** The sentence for a Hub error code; anything else (already a sentence) passes through. */
export function ssoErrorText(code: string): string {
  return CODES[code] ?? code;
}

/** `GET /xenon/api/v1/auth/sso/config`. */
export interface SsoConfigView {
  /** `entra`, or `oidc` for any OpenID Connect provider by its issuer (ADR-0054). */
  provider?: 'entra' | 'oidc';
  tenantId: string | null;
  issuer?: string | null;
  rolesClaim?: string;
  displayName?: string | null;
  clientId: string;
  clientSecretHint: string | null;
  roleMap: Record<string, 'org_admin' | 'engineer' | 'viewer'>;
  enabled: boolean;
  localPasswords: boolean;
  sessionMaxMinutes: number;
  apiKeyMaxDays: number;
  testedAt: string | null;
  updatedAt: string | null;
  /** What to register in Entra, built by the Hub from XENON_PUBLIC_URL; null while it is unset. */
  redirectUri: string | null;
}

/** The settings form: numbers are text while they are being typed. */
export interface SsoForm {
  provider: 'entra' | 'oidc';
  tenantId: string;
  /** oidc: the issuer URL, exactly as the provider states it. */
  issuer: string;
  /** oidc: the ID token claim holding role values. */
  rolesClaim: string;
  /** oidc: what the sign-in button calls the provider. */
  displayName: string;
  clientId: string;
  /** Empty means "leave the stored secret as it is". */
  clientSecret: string;
  /** A secret is already stored (the form never holds it). */
  hasSecret: boolean;
  roleAdmin: string;
  roleEngineer: string;
  roleViewer: string;
  localPasswords: boolean;
  sessionMaxMinutes: string;
  apiKeyMaxDays: string;
  /** An active organisation admin is flagged break-glass (taken from the members list). */
  hasBreakGlassAdmin: boolean;
}

export const DEFAULT_ROLES = {
  admin: 'Xenon.Admin',
  engineer: 'Xenon.Engineer',
  viewer: 'Xenon.Viewer',
} as const;

/** The Hub ends every session after 7 days, so the maximum stops there. */
export const SESSION_MINUTES = { min: 5, max: 10080 } as const;
export const KEY_DAYS = { min: 1, max: 3650 } as const;

export const emptySsoForm = (): SsoForm => ({
  provider: 'entra',
  tenantId: '',
  issuer: '',
  rolesClaim: 'roles',
  displayName: '',
  clientId: '',
  clientSecret: '',
  hasSecret: false,
  roleAdmin: DEFAULT_ROLES.admin,
  roleEngineer: DEFAULT_ROLES.engineer,
  roleViewer: DEFAULT_ROLES.viewer,
  localPasswords: true,
  sessionMaxMinutes: '480',
  apiKeyMaxDays: '90',
  hasBreakGlassAdmin: false,
});

export function formOfConfig(c: SsoConfigView, hasBreakGlassAdmin: boolean): SsoForm {
  const nameFor = (role: string, fallback: string) =>
    Object.entries(c.roleMap).find(([, r]) => r === role)?.[0] ?? fallback;
  return {
    provider: c.provider === 'oidc' ? 'oidc' : 'entra',
    tenantId: c.tenantId ?? '',
    issuer: c.issuer ?? '',
    rolesClaim: c.rolesClaim ?? 'roles',
    displayName: c.displayName ?? '',
    clientId: c.clientId,
    clientSecret: '',
    hasSecret: c.clientSecretHint !== null,
    roleAdmin: nameFor('org_admin', DEFAULT_ROLES.admin),
    roleEngineer: nameFor('engineer', DEFAULT_ROLES.engineer),
    roleViewer: nameFor('viewer', DEFAULT_ROLES.viewer),
    localPasswords: c.localPasswords,
    sessionMaxMinutes: String(c.sessionMaxMinutes),
    apiKeyMaxDays: String(c.apiKeyMaxDays),
    hasBreakGlassAdmin,
  };
}

/** True when an active organisation admin may still sign in with a password under SSO-only. */
export const hasBreakGlassAdmin = (
  members: ReadonlyArray<{ role: string; breakGlass?: boolean; status: string }>,
): boolean => members.some((m) => m.role === 'org_admin' && m.breakGlass && m.status === 'active');

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const wholeIn = (v: string, r: { min: number; max: number }): boolean =>
  /^\d+$/.test(v.trim()) && Number(v) >= r.min && Number(v) <= r.max;

/** What is wrong with the form, as sentences; empty when it can be saved. */
export function validateSsoForm(f: SsoForm): string[] {
  const out: string[] = [];
  if (f.provider === 'entra' && !GUID.test(f.tenantId.trim())) {
    out.push(
      'The tenant ID must be the directory (tenant) ID from Entra: a GUID such as 0f0e0d0c-….',
    );
  }
  if (f.provider === 'oidc') {
    if (!/^https?:\/\/[^\s]+$/.test(f.issuer.trim())) {
      out.push(
        "Enter the provider's issuer, an https:// address (its discovery document's issuer).",
      );
    }
    if (!/^[\w.:/-]{1,100}$/.test(f.rolesClaim.trim())) {
      out.push('Name the ID token claim that carries roles, such as roles or groups.');
    }
  }
  const client = f.clientId.trim();
  if (!client || client.length > 200) {
    out.push('Enter the client ID (the application ID from Entra), at most 200 characters.');
  }
  const secret = f.clientSecret.trim();
  if (!f.hasSecret && !secret) out.push('Enter the client secret from Entra.');
  else if (secret && (secret.length < 8 || secret.length > 512)) {
    out.push('The client secret must be 8 to 512 characters.');
  }
  const roles = [f.roleAdmin, f.roleEngineer, f.roleViewer].map((r) => r.trim());
  if (roles.some((r) => !r || r.length > 200)) {
    out.push('Give each Xenon role the name of an Entra app role (up to 200 characters).');
  } else if (new Set(roles).size !== roles.length) {
    out.push('Each Xenon role needs a different Entra app role name.');
  }
  if (!wholeIn(f.sessionMaxMinutes, SESSION_MINUTES)) {
    out.push(
      `The session maximum must be a whole number of minutes from ${SESSION_MINUTES.min} to ${SESSION_MINUTES.max}.`,
    );
  }
  if (!wholeIn(f.apiKeyMaxDays, KEY_DAYS)) {
    out.push(
      `The API key maximum must be a whole number of days from ${KEY_DAYS.min} to ${KEY_DAYS.max}.`,
    );
  }
  if (!f.localPasswords && !f.hasBreakGlassAdmin) {
    out.push(
      'Local passwords cannot be turned off until an active organisation admin is marked break-glass (Organisation, Members), so someone can still sign in if Microsoft is down.',
    );
  }
  return out;
}

export interface SsoSavePayload {
  provider: 'entra' | 'oidc';
  tenantId?: string;
  issuer?: string;
  rolesClaim?: string;
  displayName?: string;
  clientId: string;
  clientSecret?: string;
  roleMap: Record<string, 'org_admin' | 'engineer' | 'viewer'>;
  localPasswords: boolean;
  sessionMaxMinutes: number;
  apiKeyMaxDays: number;
}

/** The `PUT /auth/sso/config` body. An unchanged (empty) secret is left out, never re-sent. */
export function buildSavePayload(f: SsoForm): SsoSavePayload {
  const secret = f.clientSecret.trim();
  const provider = f.provider === 'oidc' ? ('oidc' as const) : ('entra' as const);
  return {
    provider,
    ...(provider === 'entra'
      ? { tenantId: f.tenantId.trim().toLowerCase() }
      : {
          // Exactly as typed (trimmed): the token's issuer must match it character for character.
          issuer: f.issuer.trim(),
          rolesClaim: f.rolesClaim.trim() || 'roles',
          ...(f.displayName.trim() ? { displayName: f.displayName.trim() } : {}),
        }),
    clientId: f.clientId.trim(),
    ...(secret ? { clientSecret: secret } : {}),
    roleMap: {
      [f.roleAdmin.trim()]: 'org_admin',
      [f.roleEngineer.trim()]: 'engineer',
      [f.roleViewer.trim()]: 'viewer',
    },
    localPasswords: f.localPasswords,
    sessionMaxMinutes: Number(f.sessionMaxMinutes),
    apiKeyMaxDays: Number(f.apiKeyMaxDays),
  };
}

/** The hint for a stored secret: the last four characters, never the secret. */
export const secretHint = (hint: string | null): string => (hint ? `••••${hint}` : 'Not set');

/** The organisation slug the sign-in page asks about: `?org=` (query or hash), else `default`. */
export function orgSlugFrom(search: string, hash: string): string {
  const fromHash = /[?&]org=([^&]+)/.exec(hash ?? '');
  const raw = new URLSearchParams(search ?? '').get('org') ?? (fromHash ? fromHash[1] : null);
  let slug = 'default';
  try {
    if (raw) slug = decodeURIComponent(raw);
  } catch {
    /* keep the default */
  }
  return /^[A-Za-z0-9_-]{1,100}$/.test(slug) ? slug : 'default';
}

export type SsoRoute =
  | { kind: 'denied'; reason: DeniedReason }
  | { kind: 'test'; role: string; claims: string[]; email: 'ok' | 'missing' | 'taken' };

/** `#/sso-denied?reason=…` and `#/sso-test?role=…&claims=…`, the Hub's redirects. Else null. */
export function parseSsoRoute(hash: string): SsoRoute | null {
  const m = /^#\/(sso-denied|sso-test)(?:\?(.*))?$/.exec(hash ?? '');
  if (!m) return null;
  const q = new URLSearchParams(m[2] ?? '');
  if (m[1] === 'sso-denied') {
    const reason = q.get('reason');
    return { kind: 'denied', reason: isDeniedReason(reason) ? reason : 'unavailable' };
  }
  // The Hub encodes each name and joins them with plain commas: split before decoding.
  const rawClaims = /(?:^|&)claims=([^&]*)/.exec(m[2] ?? '')?.[1] ?? '';
  const claims = rawClaims
    .split(',')
    .map((c) => {
      try {
        return decodeURIComponent(c).trim();
      } catch {
        return '';
      }
    })
    .filter(Boolean)
    .slice(0, 50);
  const role = q.get('role') ?? 'none';
  const email = q.get('email');
  return {
    kind: 'test',
    role: /^[a-z_]{1,20}$/.test(role) ? role : 'none',
    claims,
    // Anything but the two failures is read as fine (an older Hub sends no `email`).
    email: email === 'missing' || email === 'taken' ? email : 'ok',
  };
}

/**
 * Whether the address the Hub gave for a test sign-in may be opened: Microsoft's sign-in host
 * over HTTPS, or a plain localhost address for a development stand-in. Anything else is refused.
 */
export function isSafeSsoRedirect(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:' && u.hostname === 'login.microsoftonline.com') return true;
  return (
    (u.protocol === 'http:' || u.protocol === 'https:') &&
    (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
  );
}
