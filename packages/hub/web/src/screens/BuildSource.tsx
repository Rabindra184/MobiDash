// What a build says about where it came from and how its tests went (the build page's header).
// Text only: every value is rendered as text, and the one link goes through `safeRunUrl`.

import { STATE_COLOR, StatusDot } from '../primitives';
import type { BuildInfo, TestCounts } from '../runModel';
import {
  runLinkText,
  safeRunUrl,
  sourceParts,
  testCountParts,
  testTotalWord,
} from '../testResultsModel';

export function BuildSource({
  info,
  tests,
}: {
  info: BuildInfo | null | undefined;
  tests: TestCounts | null | undefined;
}) {
  const parts = sourceParts(info);
  const runUrl = safeRunUrl(info?.runUrl);
  if (parts.length === 0 && !runUrl && !tests) return null;
  return (
    <section aria-label="Source and tests" className="flex flex-col gap-2">
      {(parts.length > 0 || runUrl) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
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
      )}
      {tests && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
          <span>{testTotalWord(tests.total)}</span>
          {testCountParts(tests).map((p) => (
            <span key={p.key} className="flex items-center gap-1.5">
              <StatusDot color={STATE_COLOR[p.tone]} size={8} />
              <span style={p.key === 'failed' ? { color: 'var(--state-error-text)' } : undefined}>
                {p.count} {p.word}
              </span>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
