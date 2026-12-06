/**
 * A library build named in an Appium session's capabilities: `appium:app: xenon://<app id>`, or
 * the bare id. Pure reading and rewriting; whether the library holds the app is decided elsewhere.
 */

export interface LibraryAppRef {
  /** Lower-case, as the library stores it. */
  appId: string;
  /** As the client sent it: what replies and records show in place of the Node's path. */
  written: string;
}

const SCHEME = /^xenon:\/\//i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Appium adds the prefix to a bare name and lifts `appium:options` to the top level, so every
// combination reaches it; one left unread would hand Appium the reference as a file path.
const OPTIONS = ['appium:options', 'options'];
const APP = ['app', 'appium:app'];
const OTHER_APPS = ['otherApps', 'appium:otherApps'];

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sources(caps: Record<string, unknown>): Record<string, unknown>[] {
  return [caps, ...OPTIONS.map((key) => caps[key]).filter(isObject)];
}

function valuesOf(caps: Record<string, unknown>, names: string[]): unknown[] {
  return sources(caps)
    .flatMap((source) => names.map((name) => source[name]))
    .filter((value) => value !== undefined && value !== null);
}

function isReference(value: unknown): value is string {
  return typeof value === 'string' && (SCHEME.test(value) || UUID.test(value));
}

/** `otherApps` is a path, an array of them, or that array as a JSON string. */
function entries(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: Appium takes it as one path.
    }
  }
  return [value];
}

export function readLibraryAppRef(
  caps: Record<string, unknown>,
): LibraryAppRef | null | { refusal: string } {
  if (valuesOf(caps, OTHER_APPS).flatMap(entries).some(isReference)) {
    return {
      refusal: 'A library app reference in otherApps is not supported: name it in appium:app',
    };
  }
  const values = valuesOf(caps, APP);
  const written = values.find(isReference);
  if (written === undefined) return null;
  // Which spelling wins is Appium's business; guessing could test a build the test did not name.
  if (values.some((value) => value !== written)) {
    return { refusal: 'app and appium:app name different values, one of them a library app' };
  }
  const appId = written.replace(SCHEME, '');
  if (!UUID.test(appId)) {
    return { refusal: 'xenon:// must be followed by a library app id' };
  }
  return { appId: appId.toLowerCase(), written };
}

/** A copy of caps with every spelling that held the app set to `value`. */
export function withApp(caps: Record<string, unknown>, value: string): Record<string, unknown> {
  const replaced = (source: Record<string, unknown>): Record<string, unknown> => {
    const copy = { ...source };
    for (const name of APP) {
      if (copy[name] !== undefined && copy[name] !== null) copy[name] = value;
    }
    return copy;
  };
  const out = replaced(caps);
  for (const key of OPTIONS) {
    const options = out[key];
    if (isObject(options)) out[key] = replaced(options);
  }
  return out;
}

/** `text` with every occurrence of `path` (also JSON-escaped) replaced by `written`. */
export function scrubAppPath(text: string, path: string, written: string): string {
  if (!path) return text;
  // Escaped first, since it is the longer form. split/join takes both strings literally.
  return text.split(JSON.stringify(path).slice(1, -1)).join(written).split(path).join(written);
}
