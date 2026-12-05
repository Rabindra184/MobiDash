// Device pools (ADR-0020): the request body from the editor and the Hub's refusals in words. No
// React and no network, so it can be tested on its own; the Hub checks every field again.

export interface PoolMember {
  /** `bootstrap` is the bootstrap key: kept as it is, never offered to add. */
  type: 'user' | 'service_account' | 'team' | 'bootstrap';
  id: string;
}

export interface PoolBody {
  name: string;
  description?: string;
  devices: string[];
  members: PoolMember[];
}

export interface PoolForm {
  name: string;
  description: string;
  devices: string[];
  members: PoolMember[];
}

// The OpenAPI `DeviceSetName` pattern.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The create or update body from the editor, or the first problem. */
export function poolBody(form: PoolForm): { body: PoolBody } | { error: string } {
  const name = form.name.trim();
  if (!name) return { error: 'Give the pool a name.' };
  if (!NAME.test(name)) {
    return {
      error:
        'A pool name is 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.',
    };
  }
  const description = form.description.trim();
  if (description.length > 500) return { error: 'A description is at most 500 characters.' };
  const devices = [...new Set(form.devices)];
  const seen = new Set<string>();
  const members = form.members.filter((m) => {
    const key = `${m.type}:${m.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const body: PoolBody = { name, devices, members };
  if (description) body.description = description;
  return { body };
}

/** A refusal from the pools routes in words, naming what clashed. */
export function poolErrorText(err: {
  error?: string;
  message?: string;
  devices?: string[];
  members?: PoolMember[];
}): string {
  const list = (xs?: string[]) => (xs?.length ? `: ${xs.join(', ')}` : '');
  switch (err.error) {
    case 'name_taken':
      return 'A pool with that name already exists.';
    case 'device_in_another_pool':
      return `A device can be in one pool only, and these are already in another${list(err.devices)}.`;
    case 'unknown_device':
      return `These devices are not in this organisation${list(err.devices)}.`;
    case 'unknown_member':
      return 'Some chosen members no longer exist. Reload and choose again.';
    default:
      return err.message ?? `The Hub refused the change (${err.error ?? 'unknown error'}).`;
  }
}
