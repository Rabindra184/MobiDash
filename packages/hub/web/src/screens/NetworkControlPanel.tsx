// A held device's network (docs/adr/0032), in Remote control's Tools while the viewer holds
// control: a profile and airplane mode, as far as the device can take them. Cleanup puts the
// radios back when control ends.

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, controlStyle, FieldError } from '../primitives';
import { changeSessionNetwork } from '../api';
import type { ApiError } from '../api';
import {
  networkAnswerText,
  networkErrorText,
  offeredProfiles,
  offersAirplane,
  PROFILE_LABEL,
} from '../networkControlModel';
import type { NetworkProfile } from '../networkControlModel';

const input = { ...controlStyle, width: '100%', height: 32, fontSize: 13 };

/**
 * The last profile applied and the Node's answer, per control session: the Hub keeps no state,
 * and the panel remounts when Tools closes and opens, so the select would otherwise fall back to
 * Normal while the device is Offline.
 */
const lastApplied = new Map<string, { profile: NetworkProfile; status: string | null }>();

export function NetworkControlPanel({
  sessionId,
  capabilities,
  deviceType,
}: {
  sessionId: string;
  capabilities: string[] | null;
  deviceType?: 'real' | 'emulator' | 'simulator';
}) {
  const profiles = offeredProfiles(capabilities, deviceType);
  const airplane = offersAirplane(capabilities);
  const [profile, setProfile] = useState<NetworkProfile>(
    () => lastApplied.get(sessionId)?.profile ?? 'Normal',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(
    () => lastApplied.get(sessionId)?.status ?? null,
  );

  if (profiles.length === 0 && !airplane) {
    return (
      <p className="m-0 rounded-control bg-inset px-3 py-2.5 text-xs leading-5 text-text-muted">
        This device's network cannot be changed. Offline and airplane mode need an Android phone
        over USB; slower networks need an emulator.
      </p>
    );
  }

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const answer = await changeSessionNetwork(sessionId, body);
      const text = networkAnswerText(answer);
      setStatus(text);
      const prev = lastApplied.get(sessionId);
      lastApplied.set(sessionId, {
        profile: answer.network?.profile ?? prev?.profile ?? 'Normal',
        status: text,
      });
    } catch (err) {
      const e2 = err as ApiError;
      setError(networkErrorText(e2.code, e2.detail ?? e2.message, e2.outcomeUnknown));
    } finally {
      setBusy(false);
    }
  };
  const apply = (e: FormEvent) => {
    e.preventDefault();
    void send({ profile });
  };

  return (
    <div className="flex flex-col gap-3">
      {profiles.length > 0 && (
        <form onSubmit={apply} className="flex items-end gap-2" aria-label="Network profile">
          <div className="min-w-0 flex-1">
            <label className="mb-1 block text-xs font-medium text-text-muted" htmlFor="nc-profile">
              Profile
            </label>
            <select
              id="nc-profile"
              value={profile}
              onChange={(e) => setProfile(e.target.value as NetworkProfile)}
              style={input}
            >
              {profiles.map((p) => (
                <option key={p} value={p}>
                  {PROFILE_LABEL[p]}
                </option>
              ))}
            </select>
          </div>
          <Btn type="submit" variant="secondary" size="md" disabled={busy}>
            {busy ? 'Applying…' : 'Apply'}
          </Btn>
        </form>
      )}
      {airplane && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-muted">Airplane mode</span>
          <span className="flex gap-2">
            <Btn
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void send({ airplane: true })}
            >
              Turn on
            </Btn>
            <Btn
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void send({ airplane: false })}
            >
              Turn off
            </Btn>
          </span>
        </div>
      )}
      {error && <FieldError>{error}</FieldError>}
      {status && (
        <p role="status" className="m-0 text-xs text-text-secondary">
          {status}
        </p>
      )}
      <span className="text-xs leading-4 text-text-muted">Put back when control ends.</span>
    </div>
  );
}
