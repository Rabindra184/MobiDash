/**
 * Signing and provisioning of an uploaded app (XEN-112), read from the stored file like its
 * identity (appIdentity.ts): an APK's signature scheme, an IPA's code signature and its
 * `embedded.mobileprovision`. A zipped simulator `.app` (XEN-188) is recorded as
 * `target: simulator` with no profile. Decides what can never install on a test device (unsigned, App
 * Store or expired profile, profile for another bundle id) at upload, and which device a profile
 * allows at install. The profile's CMS signature is not verified here: iOS does that on install;
 * this is about refusing early with a clear reason.
 */

export type ProfileKind = 'development' | 'ad_hoc' | 'enterprise' | 'app_store';

export type AppSigning =
  | {
      platform: 'android';
      /** Signature schemes found: `v1` (JAR), `v2`, `v3`, `v3.1`. */
      schemes: string[];
    }
  | {
      platform: 'ios';
      profile: {
        name: string | null;
        uuid: string | null;
        teamId: string | null;
        kind: ProfileKind;
        /** ISO time; installs are refused after it. */
        expiresAt: string;
        /** The devices a development or ad hoc profile names; `all` for enterprise. */
        devices: string[] | 'all';
      };
    }
  | {
      platform: 'ios';
      /**
       * A zipped `.app` built for the iOS simulator (docs/adr/0039): no profile, installed only
       * on simulators.
       */
      target: 'simulator';
      /** Whether it has `_CodeSignature/CodeResources` (Xcode signs to run locally); not required. */
      codeSigned: boolean;
    };

/** A simulator build's signing: nothing to check, since a simulator runs unsigned apps. */
export function simulatorSigning(hasCodeSignature: boolean): AppSigning {
  return { platform: 'ios', target: 'simulator', codeSigned: hasCodeSignature };
}

/** The kind of signing, for audit details: APK schemes, the profile's kind, or `simulator`. */
export function signingSummary(signing: AppSigning): string {
  if (signing.platform === 'android') return signing.schemes.join(',');
  return 'profile' in signing ? signing.profile.kind : 'simulator';
}

export class AppSigningError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AppSigningError';
  }
}

const fail = (code: string, message: string): never => {
  throw new AppSigningError(code, message);
};

// ── Android ───

const V2_BLOCK_ID = 0x7109871a;
const V3_BLOCK_ID = 0xf05368c0;
const V31_BLOCK_ID = 0x1b93ad61;
export const APK_SIG_BLOCK_MAGIC = 'APK Sig Block 42';
/** Largest signing block read; real ones are a few KB. */
export const MAX_SIGNING_BLOCK_BYTES = 1024 * 1024;

/** v1 signature files: META-INF/<name>.RSA, .DSA or .EC (with a .SF beside it). */
const V1_SIGNATURE = /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i;

/**
 * Signature schemes of an APK, from its entry names and the APK Signing Block that sits just
 * before the central directory (`block`, or null when there is none).
 */
export function apkSchemes(entryNames: string[], block: Buffer | null): string[] {
  const schemes: string[] = [];
  if (entryNames.some((n) => V1_SIGNATURE.test(n))) schemes.push('v1');
  if (block) {
    // size u64, then pairs of (length u64, id u32, value), then size u64 and the magic.
    let at = 8;
    const end = block.length - 24;
    while (at + 12 <= end) {
      const length = Number(block.readBigUInt64LE(at));
      if (length < 4 || at + 8 + length > end) break;
      const id = block.readUInt32LE(at + 8);
      if (id === V2_BLOCK_ID) schemes.push('v2');
      else if (id === V3_BLOCK_ID) schemes.push('v3');
      else if (id === V31_BLOCK_ID) schemes.push('v3.1');
      at += 8 + length;
    }
  }
  return schemes;
}

export function androidSigning(entryNames: string[], block: Buffer | null): AppSigning {
  const schemes = apkSchemes(entryNames, block);
  if (schemes.length === 0) {
    fail('unsigned', 'the APK is not signed; sign it (a debug key is fine) and upload it again');
  }
  return { platform: 'android', schemes };
}

// ── iOS ───

type PlistValue = string | number | boolean | Date | PlistValue[] | { [key: string]: PlistValue };

/** A small XML property list parser: dict, array, string, integer, real, date, true, false, data. */
export function parseXmlPlist(text: string): PlistValue {
  const tokens =
    /<(\/?)(plist|dict|array|key|string|integer|real|date|data|true|false)\b[^>]*?(\/?)>/g;
  const stack: { node: any; key: string | null }[] = [];
  let root: PlistValue | undefined;
  const put = (value: PlistValue) => {
    const top = stack[stack.length - 1];
    if (!top) {
      root = value;
      return;
    }
    if (Array.isArray(top.node)) top.node.push(value);
    else if (top.key !== null) {
      top.node[top.key] = value;
      top.key = null;
    }
  };
  let m: RegExpExecArray | null;
  while ((m = tokens.exec(text))) {
    const [, closing, tag, selfClosing] = m;
    if (tag === 'plist') continue;
    if (tag === 'dict' || tag === 'array') {
      if (selfClosing) put(tag === 'dict' ? {} : []);
      else if (closing) {
        const done = stack.pop();
        if (!done) throw new Error('unbalanced plist');
        put(done.node);
      } else stack.push({ node: tag === 'dict' ? {} : [], key: null });
      continue;
    }
    if (tag === 'true' || tag === 'false') {
      put(tag === 'true');
      continue;
    }
    if (closing) continue;
    if (selfClosing) {
      put('');
      continue;
    }
    const end = text.indexOf(`</${tag}>`, tokens.lastIndex);
    if (end < 0) throw new Error('unterminated plist element');
    const raw = text
      .slice(tokens.lastIndex, end)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
    tokens.lastIndex = end + tag.length + 3;
    if (tag === 'key') {
      const top = stack[stack.length - 1];
      if (top && !Array.isArray(top.node)) top.key = raw;
    } else if (tag === 'integer' || tag === 'real') put(Number(raw));
    else if (tag === 'date') put(new Date(raw));
    else put(raw.trim());
  }
  if (root === undefined) throw new Error('empty plist');
  return root;
}

/** The XML property list inside a CMS-signed `embedded.mobileprovision`. */
export function profilePlist(der: Buffer): Record<string, PlistValue> {
  const text = der.toString('latin1');
  const start = text.indexOf('<?xml');
  const end = text.indexOf('</plist>', start);
  if (start < 0 || end < 0) fail('invalid_profile', 'embedded.mobileprovision holds no profile');
  let parsed: PlistValue;
  try {
    parsed = parseXmlPlist(Buffer.from(text.slice(start, end + 8), 'latin1').toString('utf8'));
  } catch {
    return fail('invalid_profile', 'embedded.mobileprovision cannot be read');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed instanceof Date) {
    return fail('invalid_profile', 'embedded.mobileprovision is not a dictionary');
  }
  return parsed as Record<string, PlistValue>;
}

/** Whether an `application-identifier` (`TEAM.com.example.app`, `TEAM.*`, `TEAM.com.example.*`) covers `bundleId`. */
export function appIdCovers(appId: string, bundleId: string): boolean {
  const dot = appId.indexOf('.');
  if (dot < 0) return false;
  const pattern = appId.slice(dot + 1);
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return bundleId.startsWith(pattern.slice(0, -1));
  return pattern === bundleId;
}

const str = (v: PlistValue | undefined): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

/**
 * What an IPA's profile allows, or why it can never install on a test device. `hasCodeSignature`
 * says whether the app has `_CodeSignature/CodeResources`; `profile` is the embedded profile's
 * bytes, or null when there is none. A simulator build comes as a zipped `.app`
 * (`simulatorSigning`), never here.
 */
export function iosSigning(
  bundleId: string,
  hasCodeSignature: boolean,
  profile: Buffer | null,
  now: Date = new Date(),
): AppSigning {
  if (!hasCodeSignature) {
    fail('unsigned', 'the app is not code-signed; export a signed IPA from Xcode');
  }
  if (!profile) {
    fail(
      'no_profile',
      'the IPA has no embedded.mobileprovision, so it cannot install on a device; for a simulator, upload the .app zipped (ditto -c -k --keepParent X.app X.zip)',
    );
  }
  const p = profilePlist(profile!);
  const entitlements = (p.Entitlements ?? {}) as Record<string, PlistValue>;
  const appId = str(entitlements['application-identifier']);
  const teamIds = Array.isArray(p.TeamIdentifier) ? p.TeamIdentifier : [];
  const teamId = str(entitlements['com.apple.developer.team-identifier']) ?? str(teamIds[0]);
  const expires = p.ExpirationDate instanceof Date ? p.ExpirationDate : null;
  if (!expires || Number.isNaN(expires.getTime())) {
    fail('invalid_profile', 'the provisioning profile has no expiration date');
  }
  if (appId && !appIdCovers(appId, bundleId)) {
    fail('profile_mismatch', `the provisioning profile is for ${appId}, not ${bundleId}`);
  }
  const listed = Array.isArray(p.ProvisionedDevices)
    ? p.ProvisionedDevices.map((d) => str(d)).filter((d): d is string => d !== null)
    : null;
  const kind: ProfileKind =
    p.ProvisionsAllDevices === true
      ? 'enterprise'
      : listed
        ? entitlements['get-task-allow'] === true
          ? 'development'
          : 'ad_hoc'
        : 'app_store';
  if (kind === 'app_store') {
    fail(
      'app_store_profile',
      'the IPA is signed for App Store distribution, which installs on no test device; export a development, ad hoc or enterprise build',
    );
  }
  if (expires!.getTime() <= now.getTime()) {
    fail(
      'profile_expired',
      `the provisioning profile expired on ${expires!.toISOString()}; re-sign the app`,
    );
  }
  return {
    platform: 'ios',
    profile: {
      name: str(p.Name),
      uuid: str(p.UUID),
      teamId,
      kind,
      expiresAt: expires!.toISOString(),
      devices: kind === 'enterprise' ? 'all' : listed!,
    },
  };
}

/**
 * Why `signing` does not let the app install on `udid` now, or null when it does. Rows from
 * before signing was recorded (null) are not checked.
 */
export function installRefusal(
  signing: AppSigning | null,
  udid: string,
  now: Date = new Date(),
): { code: string; message: string } | null {
  // A simulator build has no profile to check; build targets are matched by the caller.
  if (!signing || signing.platform !== 'ios' || !('profile' in signing)) return null;
  const { profile } = signing;
  if (Date.parse(profile.expiresAt) <= now.getTime()) {
    return {
      code: 'profile_expired',
      message: `the app's provisioning profile expired on ${profile.expiresAt}; re-sign and upload it again`,
    };
  }
  if (
    profile.devices !== 'all' &&
    !profile.devices.some((d) => d.toLowerCase() === udid.toLowerCase())
  ) {
    return {
      code: 'device_not_provisioned',
      message: `device ${udid} is not in the app's provisioning profile (${profile.devices.length} device(s)); add it to the profile and re-sign`,
    };
  }
  return null;
}
