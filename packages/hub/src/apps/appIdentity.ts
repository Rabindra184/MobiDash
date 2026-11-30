import { inflateRawSync } from 'zlib';
import {
  APK_SIG_BLOCK_MAGIC,
  AppSigningError,
  MAX_SIGNING_BLOCK_BYTES,
  androidSigning,
  iosSigning,
  simulatorSigning,
  type AppSigning,
} from './appSigning';

/**
 * Which devices a build installs on: `device` (an APK, or an IPA signed for iPhones) or
 * `simulator` (a zipped `.app` built for the iOS simulator, docs/adr/0039).
 */
export type BuildTarget = 'device' | 'simulator';

/**
 * What an uploaded app says it is (XEN-111), read from the stored file: an APK's binary
 * AndroidManifest.xml, an IPA's own Info.plist, or the Info.plist of a zipped simulator `.app`.
 * Only the zip's central directory and that one entry are read, through ranged reads, so the
 * app's bytes never pass through the Hub (ADR-0012). Nothing the client sent (file name,
 * extension) decides the identity or the build target.
 */
export interface AppIdentity {
  platform: 'android' | 'ios';
  packageId: string;
  version: string | null;
  buildNumber: string | null;
  buildTarget: BuildTarget;
}

/** Reads `length` bytes at `offset` of the stored object. */
export type RangeReader = (offset: number, length: number) => Promise<Buffer>;

export class AppIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppIdentityError';
  }
}

const fail = (message: string): never => {
  throw new AppIdentityError(message);
};

/** Largest manifest or Info.plist read, compressed or not; real ones are a few KB. */
export const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
/** Largest central directory read: room for ~300 000 entries. */
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
/** End of central directory record plus the longest comment. */
const EOCD_SEARCH = 22 + 0xffff;

const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const IOS_BUNDLE_ID = /^[A-Za-z0-9](?:[A-Za-z0-9-]|\.(?!\.))*$/;

/**
 * Whether `id` is a package name (Android) or bundle id (iOS). The id later reaches `adb shell`,
 * so this is the gate, checked again on the Node.
 */
export function validPackageId(platform: 'android' | 'ios', id: string): boolean {
  if (id.length === 0 || id.length > 255) return false;
  return platform === 'android' ? ANDROID_PACKAGE.test(id) : IOS_BUNDLE_ID.test(id);
}

/** Version strings are shown and sent on; keep them printable and short. */
function cleanVersion(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // eslint-disable-next-line no-control-regex
  const controls = /[\x00-\x1f\x7f]/g;
  const text = String(value).replace(controls, '').trim();
  return text === '' ? null : text.slice(0, 64);
}

// ── zip, by ranged reads ───

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

async function centralDirectory(
  read: RangeReader,
  size: number,
): Promise<{ entries: ZipEntry[]; cdOffset: number }> {
  if (size < 22) fail('not a zip archive');
  const tailLength = Math.min(size, EOCD_SEARCH);
  const tail = await read(size - tailLength, tailLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('not a zip archive');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64: the locator sits just before the end record.
    const locatorAt = size - tailLength + eocd - 20;
    if (locatorAt < 0) fail('broken zip64 archive');
    const locator = await read(locatorAt, 20);
    if (locator.readUInt32LE(0) !== 0x07064b50) fail('broken zip64 archive');
    const recordAt = Number(locator.readBigUInt64LE(8));
    const record = await read(recordAt, 56);
    if (record.readUInt32LE(0) !== 0x06064b50) fail('broken zip64 archive');
    count = Number(record.readBigUInt64LE(32));
    cdSize = Number(record.readBigUInt64LE(40));
    cdOffset = Number(record.readBigUInt64LE(48));
  }
  if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES) fail('the archive lists too many files');
  if (cdOffset + cdSize > size) fail('broken zip archive');
  const cd = await read(cdOffset, cdSize);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > cd.length || cd.readUInt32LE(at) !== 0x02014b50) fail('broken zip archive');
    const method = cd.readUInt16LE(at + 10);
    let compressedSize = cd.readUInt32LE(at + 20);
    let uncompressedSize = cd.readUInt32LE(at + 24);
    const nameLength = cd.readUInt16LE(at + 28);
    const extraLength = cd.readUInt16LE(at + 30);
    const commentLength = cd.readUInt16LE(at + 32);
    let localHeaderOffset = cd.readUInt32LE(at + 42);
    const name = cd.toString('utf8', at + 46, at + 46 + nameLength);
    // ZIP64 extra field: the 64-bit values, in order, for whichever fields are saturated.
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = cd.readUInt16LE(extra);
      const length = cd.readUInt16LE(extra + 2);
      if (id === 0x0001) {
        let p = extra + 4;
        if (uncompressedSize === 0xffffffff) {
          uncompressedSize = Number(cd.readBigUInt64LE(p));
          p += 8;
        }
        if (compressedSize === 0xffffffff) {
          compressedSize = Number(cd.readBigUInt64LE(p));
          p += 8;
        }
        if (localHeaderOffset === 0xffffffff) localHeaderOffset = Number(cd.readBigUInt64LE(p));
      }
      extra += 4 + length;
    }
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    at = extraEnd + commentLength;
  }
  return { entries, cdOffset };
}

async function entryBytes(read: RangeReader, size: number, entry: ZipEntry): Promise<Buffer> {
  if (entry.compressedSize > MAX_ENTRY_BYTES || entry.uncompressedSize > MAX_ENTRY_BYTES) {
    fail(`${entry.name} is too large`);
  }
  const header = await read(entry.localHeaderOffset, 30);
  if (header.readUInt32LE(0) !== 0x04034b50) fail('broken zip archive');
  const dataAt = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (dataAt + entry.compressedSize > size) fail('broken zip archive');
  const data = await read(dataAt, entry.compressedSize);
  if (entry.method === 0) return data;
  if (entry.method !== 8) fail(`${entry.name} uses an unsupported compression method`);
  try {
    return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
  } catch {
    return fail(`${entry.name} cannot be decompressed`);
  }
}

// ── Android binary XML ───

const RES_STRING_POOL = 0x0001;
const RES_XML = 0x0003;
const RES_XML_RESOURCE_MAP = 0x0180;
const RES_XML_START_ELEMENT = 0x0102;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;

function stringPool(buf: Buffer, at: number): string[] {
  const count = buf.readUInt32LE(at + 8);
  const flags = buf.readUInt32LE(at + 16);
  const stringsStart = buf.readUInt32LE(at + 20);
  const utf8 = (flags & 0x100) !== 0;
  const strings: string[] = [];
  const offsets = at + buf.readUInt16LE(at + 2);
  for (let i = 0; i < count; i++) {
    let p = at + stringsStart + buf.readUInt32LE(offsets + i * 4);
    if (utf8) {
      // UTF-16 length, then UTF-8 byte length, each one or two bytes.
      p += buf[p] & 0x80 ? 2 : 1;
      let length = buf[p];
      if (length & 0x80) {
        length = ((length & 0x7f) << 8) | buf[p + 1];
        p += 2;
      } else p += 1;
      strings.push(buf.toString('utf8', p, p + length));
    } else {
      let length = buf.readUInt16LE(p);
      if (length & 0x8000) {
        length = ((length & 0x7fff) << 16) | buf.readUInt16LE(p + 2);
        p += 4;
      } else p += 2;
      strings.push(buf.toString('utf16le', p, p + length * 2));
    }
  }
  return strings;
}

/** package, versionCode and versionName of the `<manifest>` element of a binary manifest. */
export function manifestIdentity(buf: Buffer): AppIdentity {
  try {
    if (buf.length < 8 || buf.readUInt16LE(0) !== RES_XML) fail('not a binary AndroidManifest.xml');
    let strings: string[] = [];
    let resourceIds: number[] = [];
    let at = buf.readUInt16LE(2);
    while (at + 8 <= buf.length) {
      const type = buf.readUInt16LE(at);
      const chunkSize = buf.readUInt32LE(at + 4);
      if (chunkSize < 8) fail('broken AndroidManifest.xml');
      if (type === RES_STRING_POOL) strings = stringPool(buf, at);
      else if (type === RES_XML_RESOURCE_MAP) {
        const n = (chunkSize - 8) / 4;
        resourceIds = Array.from({ length: n }, (_, i) => buf.readUInt32LE(at + 8 + i * 4));
      } else if (type === RES_XML_START_ELEMENT) {
        const ext = at + buf.readUInt16LE(at + 2);
        if (strings[buf.readUInt32LE(ext + 4)] !== 'manifest')
          fail('the first element is not <manifest>');
        const attrStart = buf.readUInt16LE(ext + 8);
        const attrSize = buf.readUInt16LE(ext + 10);
        const attrCount = buf.readUInt16LE(ext + 12);
        const attrs: Record<string, string | number | null> = {};
        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          const nameIndex = buf.readUInt32LE(a + 4);
          const raw = buf.readUInt32LE(a + 8);
          const dataType = buf[a + 15];
          const data = buf.readUInt32LE(a + 16);
          // Obfuscated manifests blank attribute names; the resource id still says which it is.
          const name =
            resourceIds[nameIndex] === ATTR_VERSION_CODE
              ? 'versionCode'
              : resourceIds[nameIndex] === ATTR_VERSION_NAME
                ? 'versionName'
                : strings[nameIndex];
          if (!name) continue;
          attrs[name] =
            raw !== 0xffffffff && raw < strings.length
              ? strings[raw]
              : dataType === TYPE_STRING
                ? (strings[data] ?? null)
                : dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX
                  ? data
                  : null;
        }
        const packageId = typeof attrs.package === 'string' ? attrs.package : '';
        if (!validPackageId('android', packageId)) fail('the manifest names no valid package');
        return {
          platform: 'android',
          packageId,
          version: cleanVersion(attrs.versionName) ?? cleanVersion(attrs.versionCode),
          buildNumber: cleanVersion(attrs.versionCode),
          buildTarget: 'device',
        };
      }
      at += chunkSize;
    }
    return fail('AndroidManifest.xml has no <manifest> element');
  } catch (err) {
    if (err instanceof AppIdentityError) throw err;
    // An out-of-range read on a truncated or hostile file.
    return fail('broken AndroidManifest.xml');
  }
}

// ── Info.plist, binary or XML ───

/** Top-level string values, and arrays of strings, of a property list. */
type PlistStrings = Record<string, string | string[]>;

/** Top-level string values and arrays of strings of a binary property list (bplist00). */
function binaryPlistStrings(buf: Buffer): PlistStrings {
  if (buf.length < 40) fail('broken Info.plist');
  const trailer = buf.length - 32;
  const offsetSize = buf[trailer + 6];
  const refSize = buf[trailer + 7];
  const objectCount = Number(buf.readBigUInt64BE(trailer + 8));
  const top = Number(buf.readBigUInt64BE(trailer + 16));
  const tableAt = Number(buf.readBigUInt64BE(trailer + 24));
  if (objectCount > 1_000_000) fail('broken Info.plist');
  const uint = (at: number, n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + buf[at + i];
    return v;
  };
  const offsetOf = (ref: number) => uint(tableAt + ref * offsetSize, offsetSize);
  const lengthAt = (at: number): [number, number] => {
    const low = buf[at] & 0x0f;
    if (low !== 0x0f) return [low, at + 1];
    const n = 1 << (buf[at + 1] & 0x0f);
    return [uint(at + 2, n), at + 2 + n];
  };
  const stringAt = (ref: number): string | null => {
    const at = offsetOf(ref);
    const kind = buf[at] >> 4;
    const [length, start] = lengthAt(at);
    if (kind === 0x5) return buf.toString('latin1', start, start + length);
    if (kind === 0x6) {
      const chars = Buffer.from(buf.subarray(start, start + length * 2));
      chars.swap16();
      return chars.toString('utf16le');
    }
    return null;
  };
  /** An array whose items are all strings; null for anything else. */
  const stringArrayAt = (ref: number): string[] | null => {
    const at = offsetOf(ref);
    if (buf[at] >> 4 !== 0xa) return null;
    const [length, start] = lengthAt(at);
    if (length > 64) return null;
    const items: string[] = [];
    for (let i = 0; i < length; i++) {
      const item = stringAt(uint(start + i * refSize, refSize));
      if (item === null) return null;
      items.push(item);
    }
    return items;
  };
  const at = offsetOf(top);
  if (buf[at] >> 4 !== 0xd) fail('Info.plist is not a dictionary');
  const [count, start] = lengthAt(at);
  const out: PlistStrings = {};
  for (let i = 0; i < count; i++) {
    const key = stringAt(uint(start + i * refSize, refSize));
    const valueRef = uint(start + (count + i) * refSize, refSize);
    const value = stringAt(valueRef) ?? stringArrayAt(valueRef);
    if (key !== null && value !== null) out[key] = value;
  }
  return out;
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return XML_ENTITIES[e] ?? m;
  });
}

/**
 * Top-level `<key>`/`<string>` pairs of an XML property list, and top-level arrays of strings;
 * other nested containers are skipped.
 */
function xmlPlistStrings(text: string): PlistStrings {
  const out: PlistStrings = {};
  const tags = /<(\/?)(dict|array|key|string|integer|real|date|data|true|false)\s*(\/?)>/g;
  let depth = 0;
  let key: string | null = null;
  // A top-level array being read: its key and its strings (null once it holds anything else).
  let array: { key: string; items: string[] | null } | null = null;
  let m: RegExpExecArray | null;
  while ((m = tags.exec(text))) {
    const [, closing, tag, selfClosing] = m;
    if (tag === 'dict' || tag === 'array') {
      if (selfClosing) {
        if (depth === 1) {
          if (key !== null && tag === 'array') out[key] = [];
          key = null;
        } else if (depth === 2 && array) array.items = null;
      } else if (closing) {
        depth--;
        if (depth === 1 && array) {
          if (array.items) out[array.key] = array.items;
          array = null;
        }
      } else {
        if (depth === 1) {
          if (key !== null && tag === 'array') array = { key, items: [] };
          key = null;
        } else if (depth === 2 && array) array.items = null;
        depth++;
      }
      continue;
    }
    if (closing || selfClosing) {
      if (depth === 1 && selfClosing) key = null;
      if (depth === 2 && selfClosing && array) array.items = null;
      continue;
    }
    const end = text.indexOf(`</${tag}>`, tags.lastIndex);
    if (end < 0) fail('broken Info.plist');
    const value = unescapeXml(text.slice(tags.lastIndex, end));
    tags.lastIndex = end + tag.length + 3;
    if (depth === 2 && array) {
      if (tag === 'string' && array.items && array.items.length < 64) array.items.push(value);
      else array.items = null;
      continue;
    }
    if (depth !== 1) continue;
    if (tag === 'key') key = value;
    else {
      if (key !== null && tag === 'string') out[key] = value;
      key = null;
    }
  }
  return out;
}

/**
 * The identity in an Info.plist. A build whose `CFBundleSupportedPlatforms` names
 * `iPhoneSimulator` is a simulator build; anything else is taken for a device build.
 */
export function infoPlistIdentity(buf: Buffer): AppIdentity {
  let values: PlistStrings;
  try {
    values =
      buf.subarray(0, 8).toString('latin1') === 'bplist00'
        ? binaryPlistStrings(buf)
        : xmlPlistStrings(buf.toString('utf8'));
  } catch (err) {
    if (err instanceof AppIdentityError) throw err;
    return fail('broken Info.plist');
  }
  const text = (v: string | string[] | undefined): string | undefined =>
    typeof v === 'string' ? v : undefined;
  const packageId = (text(values.CFBundleIdentifier) ?? '').trim();
  if (!validPackageId('ios', packageId)) fail('Info.plist names no valid bundle identifier');
  const platforms = values.CFBundleSupportedPlatforms;
  const simulator = Array.isArray(platforms)
    ? platforms.includes('iPhoneSimulator')
    : platforms === 'iPhoneSimulator';
  return {
    platform: 'ios',
    packageId,
    version: cleanVersion(text(values.CFBundleShortVersionString)),
    buildNumber: cleanVersion(text(values.CFBundleVersion)),
    buildTarget: simulator ? 'simulator' : 'device',
  };
}

/** The app's own Info.plist in an IPA, never a framework's, extension's or watch app's. */
const OWN_INFO_PLIST = /^Payload\/[^/]+\.app\/Info\.plist$/;
/** The Info.plist of a zipped `.app` (a simulator build): the bundle at the archive's top. */
const BARE_APP_INFO_PLIST = /^[^/]+\.app\/Info\.plist$/;
/** What macOS's own zipping adds beside the bundle (AppleDouble files); never installed. */
const MACOS_METADATA = '__MACOSX/';

/** Where an iOS app sits in the archive: an IPA's `Payload/X.app/` or a bare `X.app/`. */
interface IosLayout {
  kind: 'ipa' | 'app';
  plist: ZipEntry;
  /** `Payload/X.app/` or `X.app/`. */
  appDir: string;
}

/**
 * The one iOS app in `entries`, as an IPA or a zipped `.app`, or why there is none: one rule
 * for identity and signing. A zipped `.app` holds nothing but the bundle and macOS's own
 * metadata. Two entries of one name are refused: which one an extractor keeps is its choice.
 */
function iosLayout(entries: ZipEntry[]): IosLayout {
  const names = new Set<string>();
  for (const e of entries) {
    if (names.has(e.name)) fail(`the archive holds ${e.name} twice`);
    names.add(e.name);
  }
  const ipa = entries.filter((e) => OWN_INFO_PLIST.test(e.name));
  const bare = entries.filter((e) => BARE_APP_INFO_PLIST.test(e.name));
  if (ipa.length > 0 && bare.length > 0) fail('the archive holds both an IPA and a bare .app');
  if (ipa.length > 1 || bare.length > 1) fail('the archive holds more than one app');
  if (ipa.length === 1) {
    return { kind: 'ipa', plist: ipa[0], appDir: ipa[0].name.slice(0, -'Info.plist'.length) };
  }
  if (bare.length === 0) fail('neither an APK, an IPA nor a zipped .app');
  const appDir = bare[0].name.slice(0, -'Info.plist'.length);
  const stray = entries.find(
    (e) => !e.name.startsWith(appDir) && !e.name.startsWith(MACOS_METADATA),
  );
  if (stray) fail(`a zipped .app must hold only the app, not ${stray.name}`);
  return { kind: 'app', plist: bare[0], appDir };
}

/** The identity of the iOS app at `layout`, checked against how it is packaged. */
async function iosIdentity(
  read: RangeReader,
  size: number,
  layout: IosLayout,
): Promise<AppIdentity> {
  const identity = infoPlistIdentity(await entryBytes(read, size, layout.plist));
  // A bare .app installs only through simctl; an iPhone takes an IPA.
  if (layout.kind === 'app' && identity.buildTarget !== 'simulator') {
    throw new AppSigningError(
      'not_simulator_build',
      'a zipped .app installs only on a simulator, and this one is not built for it (no iPhoneSimulator in CFBundleSupportedPlatforms); upload an IPA for iPhones',
    );
  }
  // An IPA is always taken for iPhones: a simulator installs only a zipped .app.
  return layout.kind === 'ipa' ? { ...identity, buildTarget: 'device' } : identity;
}

/** The APK Signing Block just before the central directory, or null when there is none. */
async function apkSigningBlock(read: RangeReader, cdOffset: number): Promise<Buffer | null> {
  if (cdOffset < 32) return null;
  const footer = await read(cdOffset - 24, 24);
  if (footer.toString('latin1', 8, 24) !== APK_SIG_BLOCK_MAGIC) return null;
  const size = Number(footer.readBigUInt64LE(0));
  if (size < 24 || size > MAX_SIGNING_BLOCK_BYTES || size + 8 > cdOffset) {
    fail('broken APK Signing Block');
  }
  return read(cdOffset - size - 8, size + 8);
}

/**
 * The identity and signing of the APK, IPA or zipped simulator `.app` held in a stored object of
 * `size` bytes. Throws AppIdentityError when it is none of these or names no valid id, and
 * AppSigningError when it can never install on a test device.
 */
export async function inspectApp(
  read: RangeReader,
  size: number,
  now: Date = new Date(),
): Promise<{ identity: AppIdentity; signing: AppSigning }> {
  const { entries, cdOffset } = await centralDirectory(read, size);
  const manifest = entries.find((e) => e.name === 'AndroidManifest.xml');
  if (manifest) {
    const identity = manifestIdentity(await entryBytes(read, size, manifest));
    const signing = androidSigning(
      entries.map((e) => e.name),
      await apkSigningBlock(read, cdOffset),
    );
    return { identity, signing };
  }
  const layout = iosLayout(entries);
  const identity = await iosIdentity(read, size, layout);
  const { appDir } = layout;
  const hasCodeSignature = entries.some((e) => e.name === `${appDir}_CodeSignature/CodeResources`);
  if (identity.buildTarget === 'simulator') {
    return { identity, signing: simulatorSigning(hasCodeSignature) };
  }
  const profileEntry = entries.find((e) => e.name === `${appDir}embedded.mobileprovision`);
  const profile = profileEntry ? await entryBytes(read, size, profileEntry) : null;
  return { identity, signing: iosSigning(identity.packageId, hasCodeSignature, profile, now) };
}

/** The identity alone, for callers that do not check signing. */
export async function readAppIdentity(read: RangeReader, size: number): Promise<AppIdentity> {
  const { entries } = await centralDirectory(read, size);
  const manifest = entries.find((e) => e.name === 'AndroidManifest.xml');
  if (manifest) return manifestIdentity(await entryBytes(read, size, manifest));
  return iosIdentity(read, size, iosLayout(entries));
}
