// What a build says about where it came from (the build page's header).
// Text only: every value is rendered as text, and the one link goes through `safeRunUrl`.

import type { BuildInfo } from '../runModel';
import { runLinkText, safeRunUrl, sourceParts } from '../testResultsModel';

export function BuildSource({ info }: { info: BuildInfo | null | undefined }) {
  const parts = sourceParts(info);
  const runUrl = safeRunUrl(info?.runUrl);
  if (parts.length === 0 && !runUrl) return null;
  return (
    <div
      aria-label="Source"
      role="group"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary"
    >
      {parts.map((p, i) => (
        <span key={p.key} className="flex items-center gap-x-3">
          {i > 0 && (
            <span aria-hidden="true" className="text-text-faint">
              ·
            </span>
          )}
          <span title={p.title} className={`break-all ${p.mono ? 'font-mono' : ''}`}>
            {p.text}
          </span>
        </span>
      ))}
      {runUrl && (
        <>
          {parts.length > 0 && (
            <span aria-hidden="true" className="text-text-faint">
              ·
            </span>
          )}
          <a
            href={runUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
            style={{ color: 'var(--focus)' }}
          >
            {runLinkText(info?.provider)}
          </a>
        </>
      )}
    </div>
  );
}
