import { deflateRawSync } from 'zlib';

/**
 * Small, real-format app files for tests: an APK is a zip holding a binary AndroidManifest.xml,
 * an IPA a zip holding Payload/<name>.app/Info.plist (XML or binary). Built here so no binary
 * fixture is checked in.
 */

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

const NO_INDEX = 0xffffffff;
const ANDROID_NS = 'http://schemas.android.com/apk/res/android';

/** A binary AndroidManifest.xml whose `<manifest>` carries these attributes. */
export function binaryManifest(attrs: {
  package: string;
  versionCode?: number;
  versionName?: string;
  /** Blank the attribute names, as obfuscators do; the resource map still names them. */
  obfuscated?: boolean;
}): Buffer {
  const strings = [
    attrs.obfuscated ? '' : 'versionCode',
    attrs.obfuscated ? '' : 'versionName',
    'package',
    'manifest',
    ANDROID_NS,
    attrs.versionName ?? '',
    attrs.package,
  ];
  const encoded = strings.map((s) => {
    const bytes = Buffer.from(s, 'utf8');
    return Buffer.concat([Buffer.from([s.length, bytes.length]), bytes, Buffer.from([0])]);
  });
  let data = Buffer.concat(encoded);
  while (data.length % 4) data = Buffer.concat([data, Buffer.from([0])]);
  const offsets: Buffer[] = [];
  let at = 0;
  for (const e of encoded) {
    offsets.push(u32(at));
    at += e.length;
  }
  const poolHeader = 28;
  const stringsStart = poolHeader + strings.length * 4;
  const poolSize = stringsStart + data.length;
  const pool = Buffer.concat([
    u16(0x0001),
    u16(poolHeader),
    u32(poolSize),
    u32(strings.length),
    u32(0),
    u32(0x100),
    u32(stringsStart),
    u32(0),
    ...offsets,
    data,
  ]);
  const resourceMap = Buffer.concat([
    u16(0x0180),
    u16(8),
    u32(16),
    u32(0x0101021b),
    u32(0x0101021c),
  ]);

  const attr = (ns: number, name: number, raw: number, type: number, value: number) =>
    Buffer.concat([u32(ns), u32(name), u32(raw), u16(8), Buffer.from([0, type]), u32(value)]);
  const list: Buffer[] = [];
  if (attrs.versionCode !== undefined) list.push(attr(4, 0, NO_INDEX, 0x10, attrs.versionCode));
  if (attrs.versionName !== undefined) list.push(attr(4, 1, 5, 0x03, 5));
  list.push(attr(NO_INDEX, 2, 6, 0x03, 6));
  const element = Buffer.concat([
    u16(0x0102),
    u16(16),
    u32(16 + 20 + 20 * list.length),
    u32(1),
    u32(NO_INDEX),
    u32(NO_INDEX),
    u32(3),
    u16(20),
    u16(20),
    u16(list.length),
    u16(0),
    u16(0),
    u16(0),
    ...list,
  ]);
  const body = Buffer.concat([pool, resourceMap, element]);
  return Buffer.concat([u16(0x0003), u16(8), u32(8 + body.length), body]);
}

/** An XML Info.plist with these top-level strings (and a nested dict that must be ignored). */
export function xmlPlist(values: Record<string, string | string[]>): Buffer {
  const str = (v: string) => `<string>${v.replace(/&/g, '&amp;')}</string>`;
  const pairs = Object.entries(values)
    .map(
      ([k, v]) =>
        `\t<key>${k}</key>\n\t${Array.isArray(v) ? `<array>\n\t\t${v.map(str).join('\n\t\t')}\n\t</array>` : str(v)}`,
    )
    .join('\n');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>NSExtension</key>
\t<dict>
\t\t<key>CFBundleIdentifier</key>
\t\t<string>com.example.nested</string>
\t</dict>
\t<key>UIRequiresFullScreen</key>
\t<true/>
${pairs}
</dict>
</plist>
`,
    'utf8',
  );
}

/** A bplist00 dictionary of ASCII strings. */
export function binaryPlist(values: Record<string, string | string[]>): Buffer {
  const entries = Object.entries(values);
  const str = (s: string) => {
    const bytes = Buffer.from(s, 'latin1');
    return bytes.length < 15
      ? Buffer.concat([Buffer.from([0x50 | bytes.length]), bytes])
      : Buffer.concat([Buffer.from([0x5f, 0x10, bytes.length]), bytes]);
  };
  const objects: Buffer[] = [];
  const n = entries.length;
  // Object 0 is the dict; keys are 1..n, values n+1..2n.
  objects.push(
    Buffer.concat([
      Buffer.from([0xd0 | n]),
      Buffer.from(entries.map((_, i) => 1 + i)),
      Buffer.from(entries.map((_, i) => 1 + n + i)),
    ]),
  );
  for (const [k] of entries) objects.push(str(k));
  // Array items come after the values: 2n+1 onwards.
  const items: string[] = [];
  for (const [, v] of entries) {
    if (Array.isArray(v)) {
      const refs = v.map((_, i) => 1 + 2 * n + items.length + i);
      items.push(...v);
      objects.push(Buffer.concat([Buffer.from([0xa0 | v.length]), Buffer.from(refs)]));
    } else objects.push(str(v));
  }
  for (const item of items) objects.push(str(item));
  const header = Buffer.from('bplist00', 'latin1');
  const offsets: number[] = [];
  let at = header.length;
  for (const o of objects) {
    offsets.push(at);
    at += o.length;
  }
  const table = Buffer.concat(offsets.map((o) => u16(o).reverse()));
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([header, ...objects, table, trailer]);
}

/** A zip archive; entries deflated unless `stored`. */
export function zip(
  entries: { name: string; data: Buffer; stored?: boolean }[],
  /** Bytes between the last entry and the central directory, e.g. an APK Signing Block. */
  beforeCentralDirectory: Buffer = Buffer.alloc(0),
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.stored ? e.data : deflateRawSync(e.data);
    const method = e.stored ? 0 : 8;
    const common = Buffer.concat([
      u16(20),
      u16(0),
      u16(method),
      u32(0),
      u32(0), // crc: not checked by the reader
      u32(data.length),
      u32(e.data.length),
      u16(name.length),
    ]);
    const local = Buffer.concat([u32(0x04034b50), common, u16(0), name, data]);
    centrals.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        common,
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        name,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const cdOffset = offset + beforeCentralDirectory.length;
  const end = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(cd.length),
    u32(cdOffset),
    u16(0),
  ]);
  return Buffer.concat([...locals, beforeCentralDirectory, cd, end]);
}

/** An APK Signing Block holding pairs with these ids (v2 0x7109871a, v3 0xf05368c0). */
export function apkSigningBlock(ids: number[]): Buffer {
  const pairs = ids.map((id) => {
    const value = Buffer.concat([u32(id), Buffer.alloc(16, 1)]);
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(value.length));
    return Buffer.concat([length, value]);
  });
  const body = Buffer.concat(pairs);
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(body.length + 8 + 16));
  return Buffer.concat([size, body, size, Buffer.from('APK Sig Block 42', 'latin1')]);
}

export function apk(
  pkg: string,
  versionCode = 42,
  versionName = '1.2.3',
  signing: 'v1' | 'v2' | 'none' = 'v1',
): Buffer {
  const entries = [
    { name: 'classes.dex', data: Buffer.from('dex\n035\0 pretend') },
    {
      name: 'AndroidManifest.xml',
      data: binaryManifest({ package: pkg, versionCode, versionName }),
    },
    { name: 'res/layout/main.xml', data: Buffer.alloc(64) },
  ];
  if (signing === 'v1') {
    entries.push(
      { name: 'META-INF/MANIFEST.MF', data: Buffer.from('Manifest-Version: 1.0\n') },
      { name: 'META-INF/CERT.SF', data: Buffer.from('Signature-Version: 1.0\n') },
      { name: 'META-INF/CERT.RSA', data: Buffer.alloc(32, 3) },
    );
  }
  return zip(entries, signing === 'v2' ? apkSigningBlock([0x7109871a, 0xf05368c0]) : undefined);
}

export interface ProfileSpec {
  /** `TEAM.<bundle id>` by default. */
  appId?: string;
  expires?: Date;
  /** Device UDIDs (development / ad hoc); omitted for enterprise and App Store. */
  devices?: string[];
  allDevices?: boolean;
  getTaskAllow?: boolean;
}

/** A fake `embedded.mobileprovision`: an XML profile wrapped in bytes standing for CMS. */
export function mobileprovision(bundleId: string, spec: ProfileSpec = {}): Buffer {
  const expires = spec.expires ?? new Date(Date.now() + 30 * 86_400_000);
  const devices =
    spec.devices === undefined
      ? ''
      : `<key>ProvisionedDevices</key><array>${spec.devices.map((d) => `<string>${d}</string>`).join('')}</array>`;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>AppIDName</key><string>Shop</string>
  <key>DeveloperCertificates</key><array><data>AAEC</data></array>
  <key>Entitlements</key>
  <dict>
    <key>application-identifier</key><string>${spec.appId ?? `TEAMID1234.${bundleId}`}</string>
    <key>com.apple.developer.team-identifier</key><string>TEAMID1234</string>
    <key>get-task-allow</key>${spec.getTaskAllow === false ? '<false/>' : '<true/>'}
    <key>keychain-access-groups</key><array><string>TEAMID1234.*</string></array>
  </dict>
  <key>ExpirationDate</key><date>${expires.toISOString().replace(/\.\d{3}Z$/, 'Z')}</date>
  <key>Name</key><string>Test profile for ${bundleId}</string>
  ${spec.allDevices ? '<key>ProvisionsAllDevices</key><true/>' : ''}
  ${devices}
  <key>TeamIdentifier</key><array><string>TEAMID1234</string></array>
  <key>UUID</key><string>0d1e2f30-4152-6374-8596-a7b8c9d0e1f2</string>
</dict>
</plist>`;
  return Buffer.concat([
    Buffer.from([0x30, 0x80, 0x06, 0x09]),
    Buffer.from(plist),
    Buffer.alloc(40, 0xa0),
  ]);
}

export const TEST_IPHONE = '00008150-000TESTIPHONE01';

export function ipa(
  bundleId: string,
  version = '2.0',
  build = '7',
  binary = false,
  profile: ProfileSpec | null = { devices: [TEST_IPHONE] },
): Buffer {
  const values = {
    CFBundleIdentifier: bundleId,
    CFBundleShortVersionString: version,
    CFBundleVersion: build,
  };
  return zip([
    { name: 'Payload/Shop.app/Shop', data: Buffer.from('macho pretend') },
    { name: 'Payload/Shop.app/Info.plist', data: binary ? binaryPlist(values) : xmlPlist(values) },
    { name: 'Payload/Shop.app/_CodeSignature/CodeResources', data: Buffer.from('<plist/>') },
    ...(profile
      ? [
          {
            name: 'Payload/Shop.app/embedded.mobileprovision',
            data: mobileprovision(bundleId, profile),
          },
        ]
      : []),
    {
      name: 'Payload/Shop.app/PlugIns/Widget.appex/Info.plist',
      data: xmlPlist({ CFBundleIdentifier: `${bundleId}.widget` }),
    },
  ]);
}

/**
 * A zipped simulator build as `ditto -c -k --keepParent Shop.app` makes it: `Shop.app/` at the
 * top, no Payload, no profile, `CFBundleSupportedPlatforms` naming the platforms (XEN-188).
 */
export function simulatorApp(
  bundleId: string,
  {
    version = '2.0',
    build = '7',
    binary = false,
    platforms = ['iPhoneSimulator'],
    extra = [],
  }: {
    version?: string;
    build?: string;
    binary?: boolean;
    platforms?: string[];
    extra?: { name: string; data: Buffer }[];
  } = {},
): Buffer {
  const values = {
    CFBundleIdentifier: bundleId,
    CFBundleShortVersionString: version,
    CFBundleSupportedPlatforms: platforms,
    CFBundleVersion: build,
  };
  return zip([
    { name: 'Shop.app/Shop', data: Buffer.from('macho pretend') },
    { name: 'Shop.app/Info.plist', data: binary ? binaryPlist(values) : xmlPlist(values) },
    { name: 'Shop.app/_CodeSignature/CodeResources', data: Buffer.from('<plist/>') },
    {
      name: 'Shop.app/PlugIns/Widget.appex/Info.plist',
      data: xmlPlist({ CFBundleIdentifier: `${bundleId}.widget` }),
    },
    { name: '__MACOSX/Shop.app/._Shop', data: Buffer.alloc(16) },
    ...extra,
  ]);
}

/** Reads a buffer the way the Hub reads the store. */
export function bufferReader(buf: Buffer) {
  return async (offset: number, length: number) => buf.subarray(offset, offset + length);
}
