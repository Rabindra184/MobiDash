/**
 * Which app a session is for. One answer for everything that needs it (metrics, performance limits,
 * the stop at the session's end, crash filing): readers of their own would disagree about the
 * spelling, or miss a library build the test named only in `appium:app`.
 */
import { validPackageId } from '../apps/appIdentity';

/** The Hub's own record of the library build a session names. */
export const LIBRARY_APP_CAPABILITY = 'xenon:libraryApp';

export interface LibraryAppBinding {
  id: string;
  packageId: string;
  /** `Device.id`s. */
  devices?: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The binding stored with the session; null unless well formed. */
export function libraryAppOf(caps: Record<string, unknown>): LibraryAppBinding | null {
  const value = caps[LIBRARY_APP_CAPABILITY];
  if (!isObject(value)) return null;
  const { id, packageId, devices } = value;
  if (!isText(id) || !isText(packageId)) return null;
  if (devices === undefined) return { id, packageId };
  if (!Array.isArray(devices) || !devices.every(isText)) return null;
  return { id, packageId, devices };
}

/** What the test itself calls `name`, in whichever spelling Appium would act on. */
function ownValue(caps: Record<string, unknown>, name: string): unknown {
  // Appium lifts what is inside `appium:options` over the top level, so options are read first.
  return [caps['appium:options'], caps.options, caps]
    .filter(isObject)
    .flatMap((source) => [source[`appium:${name}`], source[name]])
    .find((value) => value !== undefined && value !== null && value !== '');
}

/**
 * The test's own `appPackage` (`bundleId` on iOS), else the library app's; undefined when neither
 * names one or the name is not a package id, since it reaches a device shell. A test that names its
 * own app badly gets no app: the library's may not be the one it runs.
 */
export function sessionApp(caps: Record<string, unknown>, platform: string): string | undefined {
  const os = platform.toLowerCase() === 'ios' ? 'ios' : 'android';
  const app =
    ownValue(caps, os === 'ios' ? 'bundleId' : 'appPackage') ?? libraryAppOf(caps)?.packageId;
  return typeof app === 'string' && validPackageId(os, app) ? app : undefined;
}
