/**
 * Paths that read their own request body, so the global JSON parser (100 kB) leaves them alone.
 * Kept apart from their routers so `createHubServer` can import it eagerly without loading them.
 */
const OWN_BODY_PATHS = new Set(['/xenon/api/v1/builds/test-results']);

/** Express matches routes without regard to case or a trailing slash; so does this. */
export function parsesOwnBody(path: string): boolean {
  return OWN_BODY_PATHS.has(path.toLowerCase().replace(/\/+$/, ''));
}
