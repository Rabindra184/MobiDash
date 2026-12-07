// Device settings during a session (ADR-0024): which settings a device offers, the request body
// from the form, and the Hub's refusals in words. No React and no network, so it can be tested on
// its own; the Hub checks every value again.

export type SettingKey =
  | 'locale'
  | 'timeZone'
  | 'appearance'
  | 'fontScale'
  | 'displayDensity'
  | 'time'
  | 'location';

/** The device capability each setting needs; a request naming one the device lacks is refused whole. */
export const SETTING_CAPABILITY: Record<SettingKey, string> = {
  locale: 'device.locale',
  timeZone: 'device.time_zone',
  appearance: 'device.appearance',
  fontScale: 'device.font_scale',
  displayDensity: 'device.display_density',
  time: 'device.time',
  location: 'device.location',
};

export const SETTING_LABEL: Record<SettingKey, string> = {
  locale: 'Language and region',
  timeZone: 'Time zone',
  appearance: 'Appearance',
  fontScale: 'Font size',
  displayDensity: 'Display density',
  time: 'Device time',
  location: 'Location',
};

const ORDER: SettingKey[] = [
  'locale',
  'timeZone',
  'location',
  'appearance',
  'fontScale',
  'displayDensity',
  'time',
];

/** The settings this device can take, in the panel's order; none when the device does not say. */
export function availableSettings(capabilities: string[] | null): SettingKey[] {
  if (!capabilities) return [];
  return ORDER.filter((k) => capabilities.includes(SETTING_CAPABILITY[k]));
}

export interface SettingsForm {
  locale: string;
  timeZone: string;
  appearance: '' | 'light' | 'dark';
  fontScale: string;
  displayDensity: string;
  /** `datetime-local` value, in the viewer's time zone */
  time: string;
  latitude: string;
  longitude: string;
  clearLocation: boolean;
}

export const emptySettingsForm = (): SettingsForm => ({
  locale: '',
  timeZone: '',
  appearance: '',
  fontScale: '',
  displayDensity: '',
  time: '',
  latitude: '',
  longitude: '',
  clearLocation: false,
});

// The OpenAPI `SessionDeviceConfig` patterns.
const LOCALE = /^[A-Za-z]{2,3}([-_][A-Za-z]{4})?([-_]([A-Za-z]{2}|[0-9]{3}))?$/;
const TIME_ZONE = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/;

const number = (s: string): number | null => {
  const n = Number(s.trim());
  return s.trim() !== '' && Number.isFinite(n) ? n : null;
};

/** The request body from what was filled in and the device can take, or the first problem. */
export function buildDeviceConfig(
  form: SettingsForm,
  available: SettingKey[],
): { body: Record<string, unknown> } | { error: string } {
  const offered = new Set(available);
  const body: Record<string, unknown> = {};
  if (offered.has('locale') && form.locale.trim()) {
    const v = form.locale.trim();
    if (!LOCALE.test(v)) return { error: 'Language and region must be a tag such as de-DE.' };
    body.locale = v;
  }
  if (offered.has('timeZone') && form.timeZone.trim()) {
    const v = form.timeZone.trim();
    if (v.length > 64 || !TIME_ZONE.test(v) || v.includes('..')) {
      return { error: 'Time zone must be a name such as Europe/Berlin.' };
    }
    body.timeZone = v;
  }
  if (offered.has('appearance') && form.appearance) body.appearance = form.appearance;
  if (offered.has('fontScale') && form.fontScale.trim()) {
    const n = number(form.fontScale);
    if (n === null || n < 0.5 || n > 3)
      return { error: 'Font size must be 0.5 to 3 (1 is normal).' };
    body.fontScale = n;
  }
  if (offered.has('displayDensity') && form.displayDensity.trim()) {
    const n = number(form.displayDensity);
    if (n === null || !Number.isInteger(n) || n < 72 || n > 1000) {
      return { error: 'Display density must be a whole number of dpi, 72 to 1000.' };
    }
    body.displayDensity = n;
  }
  if (offered.has('time') && form.time.trim()) {
    const at = new Date(form.time);
    if (Number.isNaN(at.getTime())) return { error: 'Device time is not a date and time.' };
    body.time = at.toISOString();
  }
  if (offered.has('location')) {
    if (form.clearLocation) {
      body.location = null;
    } else if (form.latitude.trim() || form.longitude.trim()) {
      const lat = number(form.latitude);
      const lon = number(form.longitude);
      if (lat === null || lon === null) return { error: 'Give both latitude and longitude.' };
      if (lat < -90 || lat > 90) return { error: 'Latitude must be -90 to 90.' };
      if (lon < -180 || lon > 180) return { error: 'Longitude must be -180 to 180.' };
      body.location = { latitude: lat, longitude: lon };
    }
  }
  if (Object.keys(body).length === 0) return { error: 'Choose at least one setting to change.' };
  return { body };
}

const CAPABILITY_LABEL: Record<string, string> = Object.fromEntries(
  (Object.keys(SETTING_CAPABILITY) as SettingKey[]).map((k) => [
    SETTING_CAPABILITY[k],
    SETTING_LABEL[k].toLowerCase(),
  ]),
);

/** Not a form setting: Remote control's Rotate button sends it alone, so the panel never lists it. */
export const ORIENTATION_CAPABILITY = 'device.orientation';

/** Rotate needs a device that can turn and a session of yours holding it. */
export function canRotate(capabilities: string[] | null, holdsControl: boolean): boolean {
  return holdsControl && !!capabilities && capabilities.includes(ORIENTATION_CAPABILITY);
}

/** The other orientation of the picture now on screen. */
export function rotateTarget(width: number, height: number): 'portrait' | 'landscape' {
  return width > height ? 'portrait' : 'landscape';
}

/** A sentence when the device turned but the app on screen did not follow; null otherwise. */
export function rotationNote(answer: {
  orientation?: { requested: string; current: string };
}): string | null {
  const o = answer.orientation;
  if (!o || o.current === o.requested || o.current === 'unknown') return null;
  return `The app on screen stays in ${o.current}`;
}

/** A refusal from `POST /sessions/:id/device-config` in words a person can act on. */
export function configErrorText(code: string, unsupported?: string[]): string {
  switch (code) {
    case 'unsupported':
      return `This device cannot change ${
        unsupported?.length
          ? unsupported.map((c) => CAPABILITY_LABEL[c] ?? c).join(', ')
          : 'that setting'
      }.`;
    case 'not_supported_by_node':
      return "This device's Node is too old to change settings.";
    case 'lease_not_held':
    case 'lease_not_current':
      return 'You no longer have control of this device. Take control again to change settings.';
    case 'device_busy':
      return 'The device is busy with another change. Try again in a moment.';
    case 'device_unreachable':
    case 'node_offline':
    case 'node_disconnected':
      return "The device's Node cannot be reached right now.";
    case 'no_runner':
      return "The iPhone's input isn't running. Open its screen again, or try in a moment.";
    case 'appium_session':
      return 'A test is driving this device; rotate it from the test.';
    case 'device_config_unavailable':
      return 'Changing device settings is not set up on this Hub.';
    case 'timeout':
    case 'not_acknowledged':
      return 'The device did not answer in time; the setting may or may not have changed.';
    default:
      return `The device refused the change (${code}).`;
  }
}
