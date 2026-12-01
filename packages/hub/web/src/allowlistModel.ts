// The IP allowlist editor's text (ADR-0053): one entry per line, `CIDR label words`. No React and
// no network, so the parsing can be tested on its own. The Hub validates and normalises entries.

import type { IpAllowlistEntry } from './api';

/** Lines to entries: the first word is the address or CIDR, the rest a label; `#` starts a comment. */
export function parseAllowlistText(text: string): IpAllowlistEntry[] {
  const out: IpAllowlistEntry[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [cidr, ...rest] = line.split(/\s+/);
    const label = rest.join(' ').trim();
    out.push(label ? { cidr, label } : { cidr });
  }
  return out;
}

export function formatAllowlist(entries: IpAllowlistEntry[]): string {
  return entries.map((e) => (e.label ? `${e.cidr} ${e.label}` : e.cidr)).join('\n');
}
