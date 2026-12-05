// Device settings during a session (ADR-0024), in Remote control's Tools while the viewer holds
// control. Only the settings the device lists are offered; cleanup puts every one back when the
// control session ends.

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, controlStyle, FieldError } from '../primitives';
import { configureSessionDevice } from '../api';
import type { ApiError } from '../api';
import {
  availableSettings,
  buildDeviceConfig,
  configErrorText,
  emptySettingsForm,
  SETTING_LABEL,
} from '../deviceConfigModel';
import type { SettingKey, SettingsForm } from '../deviceConfigModel';

const label = 'mb-1 block text-xs font-medium text-text-muted';
const input = { ...controlStyle, width: '100%', height: 32, fontSize: 13 };

export function DeviceSettingsPanel({
  sessionId,
  capabilities,
}: {
  sessionId: string;
  capabilities: string[] | null;
}) {
  const offered = availableSettings(capabilities);
  const [form, setForm] = useState<SettingsForm>(emptySettingsForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const set = <K extends keyof SettingsForm>(k: K, v: SettingsForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setError(null);
    setApplied(null);
  };
  const has = (k: SettingKey) => offered.includes(k);

  if (offered.length === 0) {
    return (
      <p className="m-0 rounded-control bg-inset px-3 py-2.5 text-xs leading-5 text-text-muted">
        This device has no settings Xenon can change.
      </p>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const built = buildDeviceConfig(form, offered);
    if ('error' in built) {
      setError(built.error);
      return;
    }
    setBusy(true);
    try {
      await configureSessionDevice(sessionId, built.body);
      const names = (Object.keys(built.body) as SettingKey[]).map((k) =>
        SETTING_LABEL[k].toLowerCase(),
      );
      setApplied(`Changed ${names.join(', ')}.`);
      setForm(emptySettingsForm());
    } catch (err) {
      const e2 = err as ApiError & { unsupported?: string[] };
      // The Hub's own sentence names the settings an `unsupported` device lacks.
      setError(
        e2.code === 'unsupported' && e2.detail
          ? e2.detail
          : e2.code
            ? configErrorText(e2.code, e2.unsupported)
            : e2.message,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Device settings">
      {has('locale') && (
        <div>
          <label className={label} htmlFor="ds-locale">
            {SETTING_LABEL.locale}
          </label>
          <input
            id="ds-locale"
            placeholder="de-DE"
            value={form.locale}
            onChange={(e) => set('locale', e.target.value)}
            style={input}
          />
        </div>
      )}
      {has('timeZone') && (
        <div>
          <label className={label} htmlFor="ds-tz">
            {SETTING_LABEL.timeZone}
          </label>
          <input
            id="ds-tz"
            placeholder="Europe/Berlin"
            value={form.timeZone}
            onChange={(e) => set('timeZone', e.target.value)}
            style={input}
          />
        </div>
      )}
      {has('location') && (
        <fieldset className="m-0 border-0 p-0">
          <legend className={label}>{SETTING_LABEL.location}</legend>
          <div className="flex gap-2">
            <input
              aria-label="Latitude"
              placeholder="Latitude"
              inputMode="decimal"
              value={form.latitude}
              disabled={form.clearLocation}
              onChange={(e) => set('latitude', e.target.value)}
              style={input}
            />
            <input
              aria-label="Longitude"
              placeholder="Longitude"
              inputMode="decimal"
              value={form.longitude}
              disabled={form.clearLocation}
              onChange={(e) => set('longitude', e.target.value)}
              style={input}
            />
          </div>
          <label className="mt-1.5 flex items-center gap-2 text-xs text-text-secondary">
            <input
              type="checkbox"
              checked={form.clearLocation}
              onChange={(e) => set('clearLocation', e.target.checked)}
            />
            Stop simulating a location
          </label>
        </fieldset>
      )}
      {has('appearance') && (
        <div>
          <label className={label} htmlFor="ds-appearance">
            {SETTING_LABEL.appearance}
          </label>
          <select
            id="ds-appearance"
            value={form.appearance}
            onChange={(e) => set('appearance', e.target.value as SettingsForm['appearance'])}
            style={input}
          >
            <option value="">Leave as is</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </div>
      )}
      {(has('fontScale') || has('displayDensity')) && (
        <div className="flex gap-2">
          {has('fontScale') && (
            <div className="min-w-0 flex-1">
              <label className={label} htmlFor="ds-font">
                {SETTING_LABEL.fontScale}
              </label>
              <input
                id="ds-font"
                placeholder="1.0"
                inputMode="decimal"
                value={form.fontScale}
                onChange={(e) => set('fontScale', e.target.value)}
                style={input}
              />
            </div>
          )}
          {has('displayDensity') && (
            <div className="min-w-0 flex-1">
              <label className={label} htmlFor="ds-density">
                {SETTING_LABEL.displayDensity} (dpi)
              </label>
              <input
                id="ds-density"
                placeholder="480"
                inputMode="numeric"
                value={form.displayDensity}
                onChange={(e) => set('displayDensity', e.target.value)}
                style={input}
              />
            </div>
          )}
        </div>
      )}
      {has('time') && (
        <div>
          <label className={label} htmlFor="ds-time">
            {SETTING_LABEL.time}
          </label>
          <input
            id="ds-time"
            type="datetime-local"
            value={form.time}
            onChange={(e) => set('time', e.target.value)}
            style={input}
          />
        </div>
      )}
      {error && <FieldError>{error}</FieldError>}
      {applied && (
        <p role="status" className="m-0 text-xs text-text-secondary">
          {applied}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs leading-4 text-text-muted">Put back when control ends.</span>
        <Btn type="submit" variant="secondary" size="md" disabled={busy}>
          {busy ? 'Applying…' : 'Apply'}
        </Btn>
      </div>
    </form>
  );
}
